import { BatchCoalescer } from "./coalescer.ts";
import { decodeStructured, encodeStructured } from "./codec.ts";
import { DEFAULT_SCOPE_ID, resolveCoreLimits } from "./config.ts";
import { defaultCoreEnv } from "./env.ts";
import { assertSync, errConfig, OneWriteError } from "./errors.ts";
import { computePayloadHash } from "./hash.ts";
import {
  type CommittedBatchImpl,
  decodeCommittedBatch,
  encodeCommittedBatch,
  mergeCommittedBatches,
  projectCommittedBatch,
  TransactionJournal,
} from "./journal.ts";
import { compileResourceGraph } from "./resource.ts";
import { CommitRingBuffer } from "./ring-buffer.ts";
import {
  compileAtomicPlan,
  evaluateAccessPolicy,
  executeAtomicPhases,
  executeImmediateEffects,
  runEffectWithIsolatedRetry,
} from "./rules.ts";
import { CompositeSingleflight } from "./singleflight.ts";
import type {
  ActionBlueprint,
  ActionCallMeta,
  ActionContext,
  BaseActor,
  BoundActionsMap,
  ChangeCatchupResult,
  ChangeStreamPacket,
  EffectRuleSpec,
  ExecutionMode,
  ExecutionTrace,
  MutationReceipt,
  OneWriteConfig,
  OneWriteEnv,
  OneWriteInstance,
  PrepareContext,
  ReadEnvelope,
  ResourceDescriptor,
  RuleExecutionMeta,
  SavepointRunner,
  StandardSchemaV1,
  StoredIdempotencyRecord,
  SystemState,
} from "./types.ts";

interface PinnedResourceVersion {
  readonly resource: ResourceDescriptor<string, any, any>;
  readonly key: unknown;
  readonly expectedVersion: number;
}

function formatIssues(issues: readonly StandardSchemaV1.Issue[]): string {
  return issues.map((i) => i.message).join("; ");
}

async function validateAsyncSchema<TOut>(
  schema: StandardSchemaV1<any, TOut>,
  rawInput: unknown
): Promise<TOut> {
  const result = await schema["~standard"].validate(rawInput);
  if (result.issues) {
    throw OneWriteError.validationError(formatIssues(result.issues));
  }
  return result.value;
}

function validateSyncSchema<TOut>(
  schema: StandardSchemaV1<any, TOut>,
  rawInput: unknown,
  actionName: string
): TOut {
  const res = assertSync(schema["~standard"].validate(rawInput), `schema("${actionName}")`);
  if (res.issues) {
    throw OneWriteError.validationError(formatIssues(res.issues));
  }
  return res.value;
}

export function createOneWrite<
  TMutators,
  TRawTx,
  TActor extends BaseActor,
  const TActions extends Record<
    string,
    ActionBlueprint<OneWriteEnv<NoInfer<TMutators>, NoInfer<TRawTx>, NoInfer<TActor>>, any, any, any>
  >,
>(
  config: OneWriteConfig<TMutators, TRawTx, TActor, TActions>
): OneWriteInstance<OneWriteEnv<TMutators, TRawTx, TActor>, TActions> {
  type TEnv = OneWriteEnv<TMutators, TRawTx, TActor>;

  const env = config.env ?? defaultCoreEnv;
  const limits = resolveCoreLimits(config.limits);
  const guards = config.guards ?? [];
  const atomicRules = config.atomicRules ?? [];
  const effectRules = config.effectRules ?? [];

  for (const [actionName, blueprint] of Object.entries(config.actions)) {
    if (blueprint.spec.access === undefined) {
      throw errConfig(`Action "${actionName}" is missing mandatory access policy.`);
    }
  }

  const atomicPlan = compileAtomicPlan(atomicRules);

  const seedResources: ResourceDescriptor<string, any, any>[] = [];
  for (const r of atomicRules) {
    seedResources.push(...r.watch);
    if (r.phase === "derive") {
      for (const e of r.emits) {
        seedResources.push(e.resource);
      }
    }
  }
  for (const r of effectRules) {
    seedResources.push(...r.watch);
  }
  let resourceGraph = compileResourceGraph(seedResources);
  const dynamicSeeds = new Set<ResourceDescriptor<string, any, any>>(seedResources);

  const ensureResourceRegistered = (res: ResourceDescriptor<string, any, any>): void => {
    if (!resourceGraph.byName.has(res.name)) {
      dynamicSeeds.add(res);
      resourceGraph = compileResourceGraph([...dynamicSeeds]);
    }
  };

  const actionNameByBlueprint = new Map<ActionBlueprint<any, any, any, any>, string>();
  for (const [name, bp] of Object.entries(config.actions)) {
    actionNameByBlueprint.set(bp, name);
  }

  const epoch = env.randomUUID();
  let committedSeq = 0;
  let systemState: SystemState = "normal";
  let isDraining = false;
  let activeExecutions = 0;
  const drainWaiters: Set<() => void> = new Set();

  const ringBuffer = new CommitRingBuffer<CommittedBatchImpl>(limits.ringBufferCapacity);
  const streamSubscribers: Set<(packet: ChangeStreamPacket) => void> = new Set();
  const singleflight = new CompositeSingleflight();

  const streamCoalescer = new BatchCoalescer<CommittedBatchImpl>(
    limits.defaultCoalesceWindowMs,
    env,
    mergeCommittedBatches,
    async (batch) => {
      if (streamSubscribers.size === 0) return;
      const packet = batch.toWirePacket();
      if (packet.changes.length === 0) return;
      for (const sub of streamSubscribers) sub(packet);
    }
  );

  const coalescedRuleEntries: Array<{
    readonly rule: EffectRuleSpec<TActor>;
    readonly coalescer: BatchCoalescer<CommittedBatchImpl>;
  }> = effectRules
    .filter((r) => r.delivery.mode === "coalesced")
    .map((rule) => {
      const windowMs =
        rule.delivery.mode === "coalesced" && rule.delivery.windowMs !== undefined
          ? rule.delivery.windowMs
          : limits.defaultCoalesceWindowMs;
      const coalescer = new BatchCoalescer<CommittedBatchImpl>(
        windowMs,
        env,
        mergeCommittedBatches,
        async (batch) => {
          if (!batch.overlaps(rule.watch)) return;
          await runEffectWithIsolatedRetry(rule, batch, undefined, limits, env, config.observer);
        }
      );
      return { rule, coalescer };
    });

  const notifyDrainIfIdle = (): void => {
    if (activeExecutions === 0 && drainWaiters.size > 0) {
      for (const wake of drainWaiters) {
        wake();
      }
      drainWaiters.clear();
    }
  };

  const runGuardsSync = (
    actionName: string,
    parsedInput: unknown,
    actor: TActor,
    mode: ExecutionMode
  ): void => {
    for (const guard of guards) {
      assertSync(guard.check({ actionName, input: parsedInput, actor, mode }), `guard("${guard.id}")`);
    }
  };

  const executePrepareWithTimeout = async <TPrepared>(
    actionName: string,
    prepareFn: (ctx: PrepareContext<TActor>, input: any) => Promise<TPrepared>,
    parsedInput: unknown,
    actor: TActor,
    callerSignal: AbortSignal | undefined
  ): Promise<{ readonly prepared: TPrepared; readonly pins: readonly PinnedResourceVersion[] }> => {
    const controller = new AbortController();
    const onCallerAbort = (): void => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        throw new OneWriteError("PREPARE_TIMEOUT", `Action "${actionName}" aborted before prepare.`);
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const pins: PinnedResourceVersion[] = [];
    const prepCtx: PrepareContext<TActor> = {
      actor,
      signal: controller.signal,
      pin(resource, key, expectedVersion) {
        ensureResourceRegistered(resource);
        pins.push({ resource, key, expectedVersion });
      },
    };

    let timerHandle: unknown = null;
    try {
      const timeoutPromise = new Promise<never>((_resolve, reject) => {
        timerHandle = env.setTimeout(() => {
          controller.abort();
          reject(
            new OneWriteError(
              "PREPARE_TIMEOUT",
              `Action "${actionName}" prepare timed out after ${String(limits.defaultPrepareTimeoutMs)}ms.`
            )
          );
        }, limits.defaultPrepareTimeoutMs);
      });
      const prepared = await Promise.race([prepareFn(prepCtx, parsedInput), timeoutPromise]);
      return { prepared, pins };
    } finally {
      if (timerHandle !== null) {
        env.clearTimeout(timerHandle);
      }
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    }
  };

  const replayOrRepairStoredRecord = async <TOut>(
    stored: StoredIdempotencyRecord,
    operationKey: string,
    incomingHash: string,
    ruleMeta: RuleExecutionMeta<TActor>
  ): Promise<MutationReceipt<TOut>> => {
    if (stored.payloadHash !== incomingHash) {
      throw new OneWriteError(
        "IDEMPOTENCY_PAYLOAD_MISMATCH",
        `Operation key "${operationKey}" payload mismatch.`
      );
    }
    const baseReceipt = decodeStructured<MutationReceipt<TOut>>(stored.receiptEncoded);
    if (stored.effectsDone) {
      return { ...baseReceipt, idempotentReplay: true };
    }

    const batch = decodeCommittedBatch(stored.batchEncoded);
    const { warnings } = await executeImmediateEffects(
      effectRules,
      batch,
      ruleMeta,
      limits,
      env,
      config.observer,
      true
    );
    config.idempotencyStore?.markEffectsDone(stored.compositeKey);
    return {
      ...baseReceipt,
      idempotentReplay: true,
      effectWarnings: warnings,
    };
  };

  const buildActionContext = (
    tx: TRawTx,
    runSavepoint: SavepointRunner<TRawTx>,
    journal: TransactionJournal,
    actor: TActor,
    mode: ExecutionMode
  ): ActionContext<TEnv> => {
    const mutators = config.driver.createMutators(tx, journal, actor);

    const ctx: ActionContext<TEnv> = {
      mutators,
      actor,
      onRollback(compensate) {
        journal.addRb(compensate);
      },
      checkpoint<S>(fn: (subCtx: ActionContext<TEnv>) => S): S {
        journal.pushSp();
        try {
          const result = assertSync(
            runSavepoint((nestedTx) => {
              const subCtx =
                nestedTx === tx
                  ? ctx
                  : buildActionContext(nestedTx, runSavepoint, journal, actor, mode);
              return assertSync(fn(subCtx), "ctx.checkpoint");
            }),
            "driver.runSavepoint"
          );
          journal.commitSp();
          return result;
        } catch (err: unknown) {
          for (const rb of journal.rollbackSp()) {
            void rb();
          }
          throw err;
        }
      },
      invoke<TSubIn, TSubOut>(
        subBlueprint: ActionBlueprint<TEnv, TSubIn, TSubOut, false>,
        subRawInput: TSubIn
      ): TSubOut {
        const subName = actionNameByBlueprint.get(subBlueprint) ?? "anonymous_sub_action";
        if (subBlueprint.hasPrepare || typeof subBlueprint.spec.prepare === "function") {
          throw new OneWriteError(
            "NESTED_PREPARE_FORBIDDEN",
            `Nested invoke cannot target "${subName}" with prepare.`
          );
        }
        const parsedSubInput = validateSyncSchema(subBlueprint.spec.input, subRawInput, subName);
        evaluateAccessPolicy(subName, subBlueprint.spec.access, actor, parsedSubInput);
        runGuardsSync(subName, parsedSubInput, actor, mode);

        return ctx.checkpoint((subCtx) =>
          assertSync(subBlueprint.spec.run(subCtx, parsedSubInput, undefined), `invoke("${subName}")`)
        );
      },
    };
    return ctx;
  };

  const invokeTopLevelAction = async <TIn, TOut>(
    actionName: string,
    blueprint: ActionBlueprint<TEnv, TIn, TOut, boolean>,
    rawInput: TIn,
    meta: ActionCallMeta<TActor>
  ): Promise<MutationReceipt<TOut>> => {
    // 1. System state checks
    if (isDraining) {
      throw new OneWriteError("DRAINING", "Instance is draining and rejecting new write actions.");
    }
    if (systemState === "maintenance") {
      throw new OneWriteError("MAINTENANCE_MODE", "Instance is currently in maintenance mode.");
    }
    if (systemState === "readonly") {
      throw new OneWriteError("READONLY_MODE", "Instance is currently in readonly mode.");
    }

    activeExecutions += 1;
    const totalStartHr = env.hrNow();
    const mode: ExecutionMode = meta.mode ?? "normal";
    const actor = meta.actor;
    const scopeId = actor.scopeId ?? DEFAULT_SCOPE_ID;
    const operationKey = meta.operationKey;

    try {
      // 2. requireOperationKey & raw-input payloadHash BEFORE schema transform
      if (blueprint.spec.requireOperationKey && (!operationKey || operationKey.length === 0)) {
        throw OneWriteError.validationError(
          `Action "${actionName}" requires a non-empty meta.operationKey.`
        );
      }
      const payloadHash = operationKey ? computePayloadHash(rawInput) : "";
      const compositeKey = operationKey ? `${scopeId}::${actionName}::${operationKey}` : "";

      // 3. StandardSchemaV1 input validation
      const parsedInput = await validateAsyncSchema(blueprint.spec.input, rawInput);

      // 4. Fail-Closed AccessPolicy & GuardRules (receive validated parsedInput)
      evaluateAccessPolicy(actionName, blueprint.spec.access, actor, parsedInput);
      runGuardsSync(actionName, parsedInput, actor, mode);

      const ruleMeta: RuleExecutionMeta<TActor> = {
        actionName,
        actor,
        mode,
        operationKey,
      };

      const executeCoreFlow = async (): Promise<MutationReceipt<TOut>> => {
        // 5. Lockless persistent idempotency fast-check
        if (operationKey && config.idempotencyStore) {
          const fastHit = config.idempotencyStore.find(compositeKey, env.now());
          if (fastHit !== undefined) {
            return replayOrRepairStoredRecord<TOut>(fastHit, operationKey, payloadHash, ruleMeta);
          }
        }

        // 6. Optional lockless async prepare + version pinning
        let preparedValue: unknown = undefined;
        let pins: readonly PinnedResourceVersion[] = [];
        if (typeof blueprint.spec.prepare === "function") {
          const prepOut = await executePrepareWithTimeout(
            actionName,
            blueprint.spec.prepare,
            parsedInput,
            actor,
            meta.signal
          );
          preparedValue = prepOut.prepared;
          pins = prepOut.pins;
        }

        // Check whether any active AtomicRule requires exact entries (disallowing bulk summary upgrade)
        const requiresExactEntries = atomicRules.some(
          (r) => !r.skipInModes?.includes(mode) && !r.allowBulkSummary
        );
        const journal = new TransactionJournal(
          limits.maxExactFactsPerTx,
          !requiresExactEntries,
          ensureResourceRegistered
        );

        const hasImmediateRulesConfigured = effectRules.some(
          (r) => r.delivery.mode === "immediate" && !r.skipInModes?.includes(mode)
        );

        let txReplayHit: StoredIdempotencyRecord | undefined;
        let committedBatch: CommittedBatchImpl | null = null;
        let preliminaryReceipt!: MutationReceipt<TOut>;
        let hasMatchingImmediateEffects = false;

        // 7. Synchronous Unit-of-Work Transaction
        const atomicStartHr = env.hrNow();
        try {
          const txOutcome = config.driver.runTransaction((tx, runSavepoint) => {
            // 7a. In-transaction idempotency re-check (prevents race across lockless prepare)
            if (operationKey && config.idempotencyStore) {
              const inTxHit = config.idempotencyStore.findInTx(tx, compositeKey, env.now());
              if (inTxHit !== undefined) {
                txReplayHit = inTxHit;
                return "REPLAY" as const;
              }
            }

            // 7b. Verify all pinned entity versions from prepare()
            for (const pin of pins) {
              const reader = pin.resource.config.readVersion;
              if (!reader) {
                throw errConfig(`Pinned resource "${pin.resource.name}" lacks readVersion.`);
              }
              const currentVer = assertSync(reader(tx, pin.key), `${pin.resource.name}.readVersion`);
              if (currentVer !== pin.expectedVersion) {
                throw OneWriteError.revisionConflict(
                  pin.resource.name,
                  pin.resource.config.serializeKey(pin.key),
                  currentVer != null ? { remoteVersion: currentVer } : undefined
                );
              }
            }

            // 7c. Execute business Action.run
            const actionCtx = buildActionContext(tx, runSavepoint, journal, actor, mode);
            const output = assertSync(
              blueprint.spec.run(actionCtx, parsedInput, preparedValue),
              `Action("${actionName}")`
            );

            // 7d. Four-phase AtomicRules (skipped if journal is empty No-op)
            let triggeredAtomicRules: readonly string[] = [];
            const isNoOp = journal.isEmpty();
            if (!isNoOp) {
              triggeredAtomicRules = executeAtomicPhases(
                atomicPlan,
                tx,
                journal,
                actor,
                ruleMeta,
                limits.maxCascadeDepth,
                config.driver.createMutators
              );
            }

            const nextSeq = isNoOp ? committedSeq : committedSeq + 1;
            const projected = isNoOp
              ? null
              : projectCommittedBatch(
                  journal,
                  resourceGraph,
                  epoch,
                  nextSeq,
                  limits.defaultCoalesceThreshold
                );

            hasMatchingImmediateEffects =
              projected !== null &&
              hasImmediateRulesConfigured &&
              effectRules.some(
                (r) =>
                  r.delivery.mode === "immediate" &&
                  !r.skipInModes?.includes(mode) &&
                  projected.overlaps(r.watch)
              );

            const atomicDurationMs = env.hrNow() - atomicStartHr;
            const trace: ExecutionTrace = {
              actionName,
              actorId: actor.id,
              scopeId,
              mode,
              durationMs: env.hrNow() - totalStartHr,
              atomicDurationMs,
              triggeredAtomicRules,
              triggeredImmediateEffects: [],
            };

            preliminaryReceipt = {
              data: output,
              epoch,
              seq: nextSeq,
              entityVersions: journal.entityVersions,
              idempotentReplay: false,
              effectWarnings: [],
              trace,
            };

            // 7e. Same-transaction persistent idempotency save
            if (operationKey && config.idempotencyStore) {
              const nowMs = env.now();
              const batchForStore =
                projected ??
                projectCommittedBatch(
                  journal,
                  resourceGraph,
                  epoch,
                  nextSeq,
                  limits.defaultCoalesceThreshold
                );
              const saveRes = assertSync(
                config.idempotencyStore.saveInTx(
                  tx,
                  {
                    compositeKey,
                    payloadHash,
                    receiptEncoded: encodeStructured(preliminaryReceipt),
                    batchEncoded: encodeCommittedBatch(batchForStore),
                    effectsDone: !hasMatchingImmediateEffects,
                    expiresAt: nowMs + limits.defaultIdempotencyTtlMs,
                  },
                  nowMs
                ),
                "idempotencyStore.saveInTx"
              );
              if (!saveRes.inserted) {
                throw new Error("__OW_IDEMPOTENCY_CONFLICT__");
              }
            }

            // 7f. Pre-commit physical verification hook (used by @onewrite/testing attachSqliteAuditor)
            config.observer?.onBeforeCommit?.(tx, journal);

            committedBatch = projected;
            return "COMMITTED" as const;
          });

          assertSync(txOutcome, "driver.runTransaction");

          if (txOutcome === "REPLAY" && txReplayHit !== undefined && operationKey) {
            return replayOrRepairStoredRecord<TOut>(txReplayHit, operationKey, payloadHash, ruleMeta);
          }
        } catch (err: unknown) {
          for (const rb of journal.popRollbacks()) {
            await rb();
          }
          if (
            err instanceof Error &&
            err.message === "__OW_IDEMPOTENCY_CONFLICT__" &&
            operationKey &&
            config.idempotencyStore
          ) {
            const winner = config.idempotencyStore.find(compositeKey, env.now());
            if (winner !== undefined) {
              return replayOrRepairStoredRecord<TOut>(winner, operationKey, payloadHash, ruleMeta);
            }
          }
          throw err;
        }

        // Physical COMMIT succeeded!
        const atomicElapsed = preliminaryReceipt.trace.atomicDurationMs;
        if (atomicElapsed > limits.slowAtomicPhaseWarnMs) {
          config.observer?.onSlowAtomicPhase?.({
            actionName,
            durationMs: atomicElapsed,
            thresholdMs: limits.slowAtomicPhaseWarnMs,
            actor,
          });
        }

        if (committedBatch === null) {
          config.observer?.onActionComplete?.(preliminaryReceipt.trace);
          return preliminaryReceipt;
        }

        // 8a. Advance global seq & synchronously push into RingBuffer BEFORE branching to coalescers (zero 16ms blind window!)
        committedSeq = preliminaryReceipt.seq;
        const batch: CommittedBatchImpl = committedBatch;
        ringBuffer.push(batch);

        // 8b. Enqueue coalesced stream & coalesced EffectRules
        streamCoalescer.push(batch);
        for (const entry of coalescedRuleEntries) {
          if (
            !entry.rule.skipInModes?.includes(mode) &&
            batch.overlaps(entry.rule.watch)
          ) {
            entry.coalescer.push(batch);
          }
        }

        // 8c. Await immediate EffectRules before returning Receipt
        const { ids: triggeredIds, warnings } = await executeImmediateEffects(
          effectRules,
          batch,
          ruleMeta,
          limits,
          env,
          config.observer,
          Boolean(operationKey && config.idempotencyStore)
        );

        if (hasMatchingImmediateEffects && operationKey && config.idempotencyStore) {
          config.idempotencyStore.markEffectsDone(compositeKey);
        }

        const finalTrace: ExecutionTrace = {
          ...preliminaryReceipt.trace,
          durationMs: env.hrNow() - totalStartHr,
          triggeredImmediateEffects: triggeredIds,
        };
        const finalReceipt: MutationReceipt<TOut> = {
          ...preliminaryReceipt,
          effectWarnings: warnings,
          trace: finalTrace,
        };

        config.observer?.onActionComplete?.(finalTrace);
        return finalReceipt;
      };

      if (operationKey) {
        return await singleflight.run(compositeKey, operationKey, payloadHash, executeCoreFlow);
      }
      return await executeCoreFlow();
    } finally {
      activeExecutions -= 1;
      notifyDrainIfIdle();
    }
  };

  const boundActions: Record<string, unknown> = {};
  for (const [name, blueprint] of Object.entries(config.actions)) {
    boundActions[name] = (
      input: unknown,
      meta: ActionCallMeta<TActor>
    ): Promise<MutationReceipt<unknown>> =>
      invokeTopLevelAction(name, blueprint, input, meta);
  }

  return {
    get epoch(): string {
      return epoch;
    },
    get seq(): number {
      return committedSeq;
    },
    actions: boundActions as BoundActionsMap<TEnv, TActions>,

    setSystemState(state: SystemState): void {
      systemState = state;
    },

    readEnvelope<T>(readFn: () => T extends PromiseLike<any> ? never : T): ReadEnvelope<T> {
      const seqBefore = committedSeq;
      const data = assertSync(readFn() as unknown as T, "readEnvelope");
      return { epoch, seq: seqBefore, data };
    },

    subscribe(listener: (packet: ChangeStreamPacket) => void): () => void {
      streamSubscribers.add(listener);
      return (): void => {
        streamSubscribers.delete(listener);
      };
    },

    getChangesSince(clientEpoch: string, afterSeq: number): ChangeCatchupResult {
      const lookup =
        clientEpoch === epoch ? ringBuffer.readSince(afterSeq, committedSeq) : { ok: false as const };
      return lookup.ok
        ? { status: "ok", packets: lookup.items.map((b) => b.toWirePacket()) }
        : { status: "resync_required", currentEpoch: epoch, currentSeq: committedSeq };
    },

    async drain(options?: { readonly timeoutMs?: number }): Promise<void> {
      isDraining = true;
      const timeoutMs = options?.timeoutMs ?? limits.defaultDrainTimeoutMs;
      let timer: unknown = null;

      const drainFlow = (async (): Promise<void> => {
        if (activeExecutions > 0) {
          await new Promise<void>((resolve) => {
            drainWaiters.add(resolve);
          });
        }
        await Promise.all([
          streamCoalescer.flushAll(),
          ...coalescedRuleEntries.map((e) => e.coalescer.flushAll()),
        ]);
      })();

      try {
        await Promise.race([
          drainFlow,
          new Promise<never>((_res, rej) => {
            timer = env.setTimeout(() => {
              rej(
                new OneWriteError(
                  "DRAINING",
                  `ow.drain() timed out after ${String(timeoutMs)}ms.`
                )
              );
            }, timeoutMs);
          }),
        ]);
      } finally {
        if (timer !== null) {
          env.clearTimeout(timer);
        }
      }
    },
  };
}
