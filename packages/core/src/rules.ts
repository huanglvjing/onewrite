import { assertSync, errConfig, OneWriteError } from "./errors.ts";
import type { CommittedBatchImpl, DirtyRoundSignal, TransactionJournal } from "./journal.ts";
import { createRestrictedDeriveJournal } from "./mutator.ts";
import { detectCyclesAndTopologicalSort } from "./tarjan.ts";
import type {
  AccessPolicy,
  AtomicRuleSpec,
  BaseActor,
  DeriveAtomicRuleSpec,
  EffectRuleSpec,
  EffectWarning,
  ExecutionMode,
  GuardRuleSpec,
  OneWriteEnv,
  OneWriteObserver,
  ResolvedCoreLimitsConfig,
  RuleExecutionMeta,
  RuntimeEnvironment,
  TerminalAtomicRuleSpec,
  VersionAtomicRuleSpec,
} from "./types.ts";

export function defineGuardRule<TEnv extends OneWriteEnv<any, any, any>>(): (
  spec: GuardRuleSpec<TEnv["actor"]>
) => GuardRuleSpec<TEnv["actor"]> {
  return (spec: GuardRuleSpec<TEnv["actor"]>): GuardRuleSpec<TEnv["actor"]> => spec;
}

export function defineAtomicRule<TEnv extends OneWriteEnv<any, any, any>>(): (
  spec: AtomicRuleSpec<TEnv["mutators"], TEnv["rawTx"], TEnv["actor"]>
) => AtomicRuleSpec<TEnv["mutators"], TEnv["rawTx"], TEnv["actor"]> {
  return (
    spec: AtomicRuleSpec<TEnv["mutators"], TEnv["rawTx"], TEnv["actor"]>
  ): AtomicRuleSpec<TEnv["mutators"], TEnv["rawTx"], TEnv["actor"]> => spec;
}

export function defineEffectRule<TEnv extends OneWriteEnv<any, any, any>>(): (
  spec: EffectRuleSpec<TEnv["actor"]>
) => EffectRuleSpec<TEnv["actor"]> {
  return (spec: EffectRuleSpec<TEnv["actor"]>): EffectRuleSpec<TEnv["actor"]> => spec;
}

export function evaluateAccessPolicy<TActor extends BaseActor, TInput>(
  actionName: string,
  policy: AccessPolicy<TActor, TInput>,
  actor: TActor,
  parsedInput: TInput
): void {
  if (policy === "public") {
    return;
  }
  const hasAuthenticatedId = typeof actor.id === "string" && actor.id.trim().length > 0;
  if (policy === "authenticated") {
    if (!hasAuthenticatedId) {
      throw OneWriteError.forbidden(`Action "${actionName}" requires an authenticated actor.`);
    }
    return;
  }
  if (typeof policy === "function") {
    const allowed = assertSync(policy({ actor, input: parsedInput }), `access("${actionName}")`);
    if (!allowed) {
      throw OneWriteError.forbidden(`Access denied for "${actionName}".`);
    }
    return;
  }
  if (!hasAuthenticatedId || !policy.roles.includes(actor.role)) {
    throw OneWriteError.forbidden(
      `Role "${actor.role}" is not permitted to invoke "${actionName}".`
    );
  }
}

export interface CompiledAtomicPlan<TMutators, TRawTx, TActor extends BaseActor> {
  readonly derive: readonly DeriveAtomicRuleSpec<TMutators, TActor>[];
  readonly version: readonly VersionAtomicRuleSpec<TRawTx, TActor>[];
  readonly audit: readonly TerminalAtomicRuleSpec<TRawTx, TActor>[];
  readonly outbox: readonly TerminalAtomicRuleSpec<TRawTx, TActor>[];
}

function sortPhaseByAfterAndId<TRule extends { readonly id: string; readonly after?: readonly string[] }>(
  rules: readonly TRule[],
  label: string
): readonly TRule[] {
  const byId: Map<string, TRule> = new Map();
  for (const r of rules) {
    if (byId.has(r.id)) {
      throw errConfig(`Duplicate AtomicRule id "${r.id}".`);
    }
    byId.set(r.id, r);
  }
  const edges: Map<string, Set<string>> = new Map();
  for (const r of rules) {
    edges.set(r.id, new Set());
  }
  for (const r of rules) {
    if (r.after) {
      for (const depId of r.after) {
        if (!byId.has(depId)) {
          throw errConfig(`Rule "${r.id}" unknown after "${depId}" in ${label}.`);
        }
        edges.get(depId)!.add(r.id);
      }
    }
  }
  const orderedIds = detectCyclesAndTopologicalSort([...byId.keys()], edges, label);
  return orderedIds.map((id) => byId.get(id)!);
}

function aspectsOverlap(
  emitted: readonly string[] | undefined,
  watched: readonly string[] | undefined
): boolean {
  if (!emitted || emitted.length === 0 || !watched || watched.length === 0) {
    return true;
  }
  for (const a of emitted) {
    if (watched.includes(a)) {
      return true;
    }
  }
  return false;
}

export function compileAtomicPlan<TMutators, TRawTx, TActor extends BaseActor>(
  rules: readonly AtomicRuleSpec<TMutators, TRawTx, TActor>[]
): CompiledAtomicPlan<TMutators, TRawTx, TActor> {
  const allIds = new Set<string>();
  const deriveRaw: DeriveAtomicRuleSpec<TMutators, TActor>[] = [];
  const versionRaw: VersionAtomicRuleSpec<TRawTx, TActor>[] = [];
  const auditRaw: TerminalAtomicRuleSpec<TRawTx, TActor>[] = [];
  const outboxRaw: TerminalAtomicRuleSpec<TRawTx, TActor>[] = [];

  for (const r of rules) {
    if (allIds.has(r.id)) {
      throw errConfig(`Duplicate AtomicRule id "${r.id}".`);
    }
    allIds.add(r.id);
    if (r.phase === "derive") {
      deriveRaw.push(r);
    } else if (r.phase === "version") {
      versionRaw.push(r);
    } else if (r.phase === "audit") {
      auditRaw.push(r);
    } else {
      outboxRaw.push(r);
    }
  }

  // Build fine-grained (resource, aspect) + explicit `after` activation graph for derive rules
  const deriveById: Map<string, DeriveAtomicRuleSpec<TMutators, TActor>> = new Map(
    deriveRaw.map((r) => [r.id, r])
  );
  const deriveEdges: Map<string, Set<string>> = new Map();
  for (const r of deriveRaw) {
    deriveEdges.set(r.id, new Set());
  }

  for (const producer of deriveRaw) {
    for (const consumer of deriveRaw) {
      for (const emitTarget of producer.emits) {
        const watchesResource = consumer.watch.some((w) => w.name === emitTarget.resource.name);
        if (watchesResource && aspectsOverlap(emitTarget.aspects, consumer.watchAspects)) {
          deriveEdges.get(producer.id)!.add(consumer.id);
        }
      }
    }
    if (producer.after) {
      for (const depId of producer.after) {
        if (!deriveById.has(depId)) {
          throw errConfig(`Derive rule "${producer.id}" unknown after "${depId}".`);
        }
        deriveEdges.get(depId)!.add(producer.id);
      }
    }
  }

  const orderedDeriveIds = detectCyclesAndTopologicalSort(
    [...deriveById.keys()],
    deriveEdges,
    "DeriveRuleGraph"
  );

  return {
    derive: orderedDeriveIds.map((id) => deriveById.get(id)!),
    version: sortPhaseByAfterAndId(versionRaw, "VersionPhase"),
    audit: sortPhaseByAfterAndId(auditRaw, "AuditPhase"),
    outbox: sortPhaseByAfterAndId(outboxRaw, "OutboxPhase"),
  };
}

function deltaMatchesRule(
  rule: {
    readonly watch: readonly { readonly name: string }[];
    readonly watchAspects?: readonly string[];
    readonly ops?: readonly string[];
    readonly skipInModes?: readonly ExecutionMode[];
  },
  delta: ReadonlyMap<string, DirtyRoundSignal>,
  mode: ExecutionMode
): boolean {
  if (rule.skipInModes?.includes(mode)) {
    return false;
  }
  for (const res of rule.watch) {
    const sig = delta.get(res.name);
    if (!sig) continue;
    if (rule.ops && rule.ops.length > 0) {
      const hasMatchingOp = rule.ops.some((op) => sig.ops.has(op as any));
      if (!hasMatchingOp) continue;
    }
    if (rule.watchAspects && rule.watchAspects.length > 0) {
      if (sig.aspects.size > 0) {
        const hasAspect = rule.watchAspects.some((a) => sig.aspects.has(a));
        if (!hasAspect) continue;
      }
    }
    return true;
  }
  return false;
}

function journalMatchesTerminalRule(
  rule: {
    readonly watch: readonly { readonly name: string }[];
    readonly watchAspects?: readonly string[];
    readonly ops?: readonly string[];
    readonly skipInModes?: readonly ExecutionMode[];
  },
  journal: TransactionJournal,
  mode: ExecutionMode
): boolean {
  if (rule.skipInModes?.includes(mode)) {
    return false;
  }
  for (const res of rule.watch) {
    if (journal.isBulkSummary(res as any)) {
      return true;
    }
    const entries = journal.entriesOf(res as any);
    if (entries.length === 0) continue;
    for (const entry of entries) {
      const opOk = !rule.ops || rule.ops.length === 0 || rule.ops.includes(entry.op);
      const aspectOk =
        !rule.watchAspects ||
        rule.watchAspects.length === 0 ||
        entry.aspects.size === 0 ||
        rule.watchAspects.some((a) => entry.aspects.has(a));
      if (opOk && aspectOk) {
        return true;
      }
    }
  }
  return false;
}

export function executeAtomicPhases<TMutators, TRawTx, TActor extends BaseActor>(
  plan: CompiledAtomicPlan<TMutators, TRawTx, TActor>,
  tx: TRawTx,
  journal: TransactionJournal,
  actor: TActor,
  meta: RuleExecutionMeta<TActor>,
  maxCascadeDepth: number,
  createMutators: (
    tx: TRawTx,
    journal: { record: TransactionJournal["record"] },
    actor: TActor
  ) => TMutators
): readonly string[] {
  const triggered: string[] = [];

  let delta = journal.popDelta();
  let round = 0;
  while (delta.size > 0 && round < maxCascadeDepth) {
    round += 1;
    for (const rule of plan.derive) {
      if (!deltaMatchesRule(rule, delta, meta.mode)) {
        continue;
      }
      const restrictedJournal = createRestrictedDeriveJournal(journal, rule.id, rule.emits);
      const deriveMutators = createMutators(tx, restrictedJournal, actor);
      assertSync(
        rule.run({ mutators: deriveMutators, actor }, journal, meta),
        `derive("${rule.id}")`
      );
      triggered.push(rule.id);
    }
    delta = journal.popDelta();
  }

  if (delta.size > 0 && plan.derive.some((r) => deltaMatchesRule(r, delta, meta.mode))) {
    throw new OneWriteError(
      "CASCADE_DEPTH_EXCEEDED",
      `Derive cascade exceeded maxCascadeDepth (${String(maxCascadeDepth)}).`
    );
  }

  for (const rule of plan.version) {
    if (!journalMatchesTerminalRule(rule, journal, meta.mode)) {
      continue;
    }
    assertSync(
      rule.run(
        {
          tx,
          recordVersion: (res, key, newVer) => journal.setVer(res, key, newVer),
        },
        journal,
        meta
      ),
      `version("${rule.id}")`
    );
    triggered.push(rule.id);
  }

  const runTerminal = (
    rules: readonly TerminalAtomicRuleSpec<TRawTx, TActor>[],
    phase: "audit" | "outbox"
  ): void => {
    for (const rule of rules) {
      if (!journalMatchesTerminalRule(rule, journal, meta.mode)) {
        continue;
      }
      assertSync(rule.run(tx, journal, meta), `${phase}("${rule.id}")`);
      triggered.push(rule.id);
    }
  };
  runTerminal(plan.audit, "audit");
  runTerminal(plan.outbox, "outbox");

  return triggered;
}

function sleepWithEnv(env: RuntimeEnvironment, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    env.setTimeout(resolve, ms);
  });
}

export async function runEffectWithIsolatedRetry<TActor extends BaseActor>(
  rule: EffectRuleSpec<TActor>,
  batch: CommittedBatchImpl,
  meta: RuleExecutionMeta<TActor> | undefined,
  limits: ResolvedCoreLimitsConfig,
  env: RuntimeEnvironment,
  observer: OneWriteObserver<any, TActor> | undefined
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown; readonly attempts: number }> {
  const maxRetries = rule.retry?.maxRetries ?? limits.defaultEffectMaxRetries;
  const baseDelayMs = rule.retry?.baseDelayMs ?? limits.defaultEffectRetryBaseMs;
  const mode = rule.delivery.mode;

  let attempts = 0;
  while (true) {
    attempts += 1;
    try {
      await rule.run(batch, meta);
      return { ok: true };
    } catch (err: unknown) {
      if (attempts <= maxRetries) {
        await sleepWithEnv(env, baseDelayMs * 2 ** (attempts - 1));
        continue;
      }
      observer?.onEffectError?.({ ruleId: rule.id, mode, error: err, attempts });
      return { ok: false, error: err, attempts };
    }
  }
}

export async function executeImmediateEffects<TActor extends BaseActor>(
  rules: readonly EffectRuleSpec<TActor>[],
  batch: CommittedBatchImpl,
  meta: RuleExecutionMeta<TActor>,
  limits: ResolvedCoreLimitsConfig,
  env: RuntimeEnvironment,
  observer: OneWriteObserver<any, TActor> | undefined,
  canThrow: boolean
): Promise<{
  readonly ids: readonly string[];
  readonly warnings: readonly EffectWarning[];
}> {
  const matching = rules.filter(
    (r) =>
      r.delivery.mode === "immediate" &&
      !r.skipInModes?.includes(meta.mode) &&
      batch.overlaps(r.watch)
  );

  if (matching.length === 0) {
    return { ids: [], warnings: [] };
  }

  const ids = matching.map((r) => r.id);
  const outcomes = await Promise.all(
    matching.map(async (rule) => ({
      rule,
      result: await runEffectWithIsolatedRetry(rule, batch, meta, limits, env, observer),
    }))
  );

  const warnings: EffectWarning[] = [];
  let fatalThrowError: OneWriteError | null = null;

  for (const { rule, result } of outcomes) {
    if (result.ok) continue;
    const message =
      result.error instanceof Error ? result.error.message : String(result.error);
    const shouldThrow =
      rule.delivery.mode === "immediate" &&
      rule.delivery.onFailure === "throw" &&
      canThrow;

    if (shouldThrow && fatalThrowError === null) {
      fatalThrowError = new OneWriteError(
        "EFFECT_EXECUTION_FAILED",
        `Immediate EffectRule "${rule.id}" failed: ${message}`,
        { cause: result.error, committed: true }
      );
    } else {
      warnings.push({ ruleId: rule.id, message });
    }
  }

  if (fatalThrowError !== null) {
    throw fatalThrowError;
  }

  return { ids, warnings };
}
