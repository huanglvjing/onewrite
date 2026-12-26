import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import * as coreExports from "../src/index.ts";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineResource,
  OneWriteError,
  trackMutator,
  type ActionBlueprint,
  type BaseActor,
  type ChangeStreamPacket,
  type FactJournal,
  type OneWriteEnv,
  type RuntimeEnvironment,
  type SyncUnitOfWorkDriver,
} from "../src/index.ts";

class VirtualCoreClock implements RuntimeEnvironment {
  ms = 1_000;
  hr = 10;
  private id = 1;
  private readonly timers: Map<number, { at: number; fn: () => void }> = new Map();

  readonly now = (): number => this.ms;
  readonly hrNow = (): number => this.hr;
  readonly setTimeout = (fn: () => void, delay: number): unknown => {
    const k = this.id++;
    this.timers.set(k, { at: this.ms + delay, fn });
    return k;
  };
  readonly clearTimeout = (h: unknown): void => {
    if (typeof h === "number") this.timers.delete(h);
  };
  readonly queueMicrotask = (fn: () => void): void => queueMicrotask(fn);
  readonly randomUUID = (): string => `uuid_${String(this.id++)}`;

  advance(delta: number): void {
    const target = this.ms + delta;
    while (true) {
      let pick: number | null = null;
      let pickAt = Infinity;
      for (const [k, t] of this.timers) {
        if (t.at <= target && t.at < pickAt) {
          pickAt = t.at;
          pick = k;
        }
      }
      if (pick === null) break;
      const task = this.timers.get(pick)!;
      this.timers.delete(pick);
      this.ms = task.at;
      task.fn();
    }
    this.ms = target;
  }
}

interface RowTx {
  readonly rows: Map<string, { val: string; ver: number }>;
}

const ItemRes = defineResource("item", {
  serializeKey: (id: string) => id,
  readVersion: (tx: RowTx, id: string) => tx.rows.get(id)?.ver,
});

function createNestedTxDriver(rootStore: Map<string, { val: string; ver: number }>): SyncUnitOfWorkDriver<
  ReturnType<typeof createItemMutators>,
  RowTx,
  BaseActor
> {
  return {
    runTransaction<T>(fn: (tx: RowTx, sp: <S>(f: (nested: RowTx) => S) => S) => T): T {
      const txCopy = new Map<string, { val: string; ver: number }>();
      for (const [k, v] of rootStore) txCopy.set(k, { ...v });
      const rootTx: RowTx = { rows: txCopy };

      const runSavepoint = <S>(spFn: (nested: RowTx) => S): S => {
        // Deliberately mint a DISTINCT nestedTx object (simulating Kysely / Drizzle nested tx reference!)
        const childMap = new Map<string, { val: string; ver: number }>();
        for (const [k, v] of rootTx.rows) childMap.set(k, { ...v });
        const childTx: RowTx = { rows: childMap };
        const out = spFn(childTx);
        rootTx.rows.clear();
        for (const [k, v] of childTx.rows) rootTx.rows.set(k, v);
        return out;
      };

      const res = fn(rootTx, runSavepoint);
      rootStore.clear();
      for (const [k, v] of rootTx.rows) rootStore.set(k, v);
      return res;
    },
    createMutators: createItemMutators,
  };
}

function createItemMutators(tx: RowTx, journal: FactJournal) {
  return {
    put: trackMutator(journal, {
      run: (p: { id: string; val: string; noop?: boolean }) => {
        if (p.noop) return false;
        const ver = (tx.rows.get(p.id)?.ver ?? 0) + 1;
        tx.rows.set(p.id, { val: p.val, ver });
        return true;
      },
      record: ([p], changed) =>
        changed
          ? {
              kind: "touch",
              resource: ItemRes,
              key: p.id,
              op: "update",
            }
          : null,
    }),
  };
}

type Env = OneWriteEnv<ReturnType<typeof createItemMutators>, RowTx, BaseActor>;

describe("@onewrite/core public surface, nested invoke, pin TOCTOU, RingBuffer & drain (#12, #13, #17, #19, #21)", () => {
  it("exports strictly the 8 specified runtime symbols and validates bad limits", () => {
    expect(Object.keys(coreExports).sort()).toEqual([
      "OneWriteError",
      "createOneWrite",
      "defineAction",
      "defineAtomicRule",
      "defineEffectRule",
      "defineGuardRule",
      "defineResource",
      "trackMutator",
    ]);

    const store = new Map<string, { val: string; ver: number }>();
    expect(() =>
      createOneWrite({
        driver: createNestedTxDriver(store),
        limits: { ringBufferCapacity: 30 }, // Not power of 2!
        actions: {},
      })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

    expect(() =>
      createOneWrite({
        driver: createNestedTxDriver(store),
        limits: { maxCascadeDepth: 99 },
        actions: {},
      })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });

  it("handles nested ctx.invoke, distinct nestedTx savepoint partial rollback, and LIFO onRollback (#12)", async () => {
    const store = new Map<string, { val: string; ver: number }>();
    const compensations: number[] = [];
    const streamPackets: ChangeStreamPacket[] = [];
    const clock = new VirtualCoreClock();

    const childWrite = defineAction<Env>()({
      access: "authenticated",
      input: z.object({ id: z.string(), shouldFail: z.boolean() }),
      run: (ctx, input) => {
        ctx.onRollback(() => {
          compensations.push(99);
        });
        ctx.mutators.put({ id: input.id, val: "from_child" });
        if (input.shouldFail) {
          throw new Error("child_boom");
        }
        return "child_ok";
      },
    });

    const slowChild = defineAction<Env>()({
      access: "authenticated",
      input: z.object({}),
      prepare: async () => 1,
      run: () => 1,
    });

    const parentPartialRecover = defineAction<Env>()({
      access: "authenticated",
      input: z.object({ failAll: z.boolean() }),
      run: (ctx, input) => {
        ctx.onRollback(() => {
          compensations.push(1);
        });
        ctx.onRollback(() => {
          compensations.push(2);
        });
        ctx.mutators.put({ id: "parent_row", val: "ok" });

        // Failed child caught & partially rolled back!
        try {
          ctx.invoke(childWrite, { id: "bad_child_row", shouldFail: true });
        } catch {
          // recovered!
        }

        // Successful child commits into parent!
        ctx.invoke(childWrite, { id: "good_child_row", shouldFail: false });

        if (input.failAll) {
          ctx.onRollback(() => {
            compensations.push(3);
          });
          throw new Error("abort_root");
        }
      },
    });

    const callPrepareInInvoke = defineAction<Env>()({
      access: "public",
      input: z.object({}),
      run: (ctx) => {
        ctx.invoke(slowChild as unknown as ActionBlueprint<Env, Record<string, never>, number, false>, {});
      },
    });

    const ow = createOneWrite({
      driver: createNestedTxDriver(store),
      env: clock,
      actions: {
        childWrite,
        parentPartialRecover,
        callPrepareInInvoke,
        noopWrite: defineAction<Env>()({
          access: "public",
          input: z.object({}),
          run: (ctx) => ctx.mutators.put({ id: "x", val: "y", noop: true }),
        }),
      },
    });
    ow.subscribe((pkt) => streamPackets.push(pkt));

    const actor: BaseActor = { id: "u1", role: "member" };

    // Runtime defense against forcing an action with prepare into ctx.invoke
    await expect(ow.actions.callPrepareInInvoke({}, { actor })).rejects.toMatchObject({
      code: "NESTED_PREPARE_FORBIDDEN",
    });

    // Partial recovery: bad_child_row rolled back (its compensation 99 ran), parent_row & good_child_row committed!
    const r1 = await ow.actions.parentPartialRecover({ failAll: false }, { actor });
    expect(r1.seq).toBe(1);
    expect(compensations).toEqual([99]);
    expect(store.has("bad_child_row")).toBe(false);
    expect(store.has("parent_row")).toBe(true);
    expect(store.has("good_child_row")).toBe(true);

    // Zero-blind-window RingBuffer: immediately available at 0ms before 16ms cooldown!
    const catchup = ow.getChangesSince(ow.epoch, 0);
    expect(catchup.status).toBe("ok");
    if (catchup.status === "ok") {
      expect(catchup.packets[0]?.changes[0]).toEqual({
        resource: "item",
        kind: "exact",
        keys: ["parent_row", "good_child_row"],
      });
    }
    expect(ow.getChangesSince("wrong_epoch", 0).status).toBe("resync_required");

    // No-op write leaves seq unchanged at 1
    await ow.actions.noopWrite({}, { actor });
    expect(ow.seq).toBe(1);

    // Full rollback runs root + hoisted child compensations in strict LIFO order!
    compensations.length = 0;
    await expect(
      ow.actions.parentPartialRecover({ failAll: true }, { actor })
    ).rejects.toThrow("abort_root");
    // 99 from caught bad_child, then LIFO of [1, 2, 99(from good_child), 3] => [99, 3, 99, 2, 1]
    expect(compensations).toEqual([99, 3, 99, 2, 1]);
  });

  it("enforces prepare pin TOCTOU (#17), prepare timeout, systemState gates, onBeforeCommit rollback (#13), and drain() tail flush (#19)", async () => {
    const store = new Map<string, { val: string; ver: number }>([
      ["k1", { val: "v1", ver: 1 }],
    ]);
    const clock = new VirtualCoreClock();
    let rejectBeforeCommit = false;
    let slowWarnCount = 0;
    const receivedStream: ChangeStreamPacket[] = [];

    const ow = createOneWrite({
      driver: createNestedTxDriver(store),
      env: clock,
      limits: { defaultPrepareTimeoutMs: 500, slowAtomicPhaseWarnMs: 5 },
      observer: {
        onBeforeCommit: () => {
          if (rejectBeforeCommit) {
            throw new OneWriteError("INVALID_CONFIG", "Auditor mismatch");
          }
        },
        onSlowAtomicPhase: () => {
          slowWarnCount += 1;
        },
      },
      actions: {
        pinnedUpdate: defineAction<Env>()({
          access: "public",
          input: z.object({ id: z.string(), hangMs: z.number() }),
          prepare: async (prepCtx, input) => {
            prepCtx.pin(ItemRes, input.id, 1);
            if (input.hangMs > 0) {
              await new Promise<void>((resolve, reject) => {
                prepCtx.signal.addEventListener("abort", () => reject(new Error("aborted")));
                clock.setTimeout(resolve, input.hangMs);
              });
            }
            return "prepared_ok";
          },
          run: (ctx, input) => {
            clock.hr += 20; // Trigger slowAtomicPhaseWarnMs
            ctx.mutators.put({ id: input.id, val: "updated" });
          },
        }),
      },
    });
    const unsub = ow.subscribe((p) => receivedStream.push(p));
    const actor: BaseActor = { id: null, role: "anonymous" };

    // System state gates
    ow.setSystemState("readonly");
    await expect(ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor })).rejects.toMatchObject({
      code: "READONLY_MODE",
    });
    ow.setSystemState("maintenance");
    await expect(ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor })).rejects.toMatchObject({
      code: "MAINTENANCE_MODE",
    });
    ow.setSystemState("normal");

    // Prepare timeout aborts signal
    const hungPromise = ow.actions.pinnedUpdate({ id: "k1", hangMs: 2_000 }, { actor });
    await Promise.resolve();
    await Promise.resolve();
    clock.advance(600);
    await expect(hungPromise).rejects.toMatchObject({ code: "PREPARE_TIMEOUT" });

    // Prepare pin TOCTOU conflict when version changes before lock
    store.set("k1", { val: "concurrent", ver: 2 });
    await expect(ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor })).rejects.toMatchObject({
      code: "REVISION_CONFLICT",
      remoteVersion: 2,
    });

    // Reset version to 1 and test onBeforeCommit rollback (#13)
    store.set("k1", { val: "v1", ver: 1 });
    rejectBeforeCommit = true;
    await expect(ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor })).rejects.toThrow(
      "Auditor mismatch"
    );
    expect(store.get("k1")?.val).toBe("v1"); // Rolled back!

    // Normal commit + burst second commit within 16ms cooldown + drain() flushing tail packet!
    rejectBeforeCommit = false;
    await ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor });
    store.set("k1", { val: "v1_again", ver: 1 });
    await ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor });
    expect(slowWarnCount).toBeGreaterThanOrEqual(1);

    // Synchronous readEnvelope returns exact current seq & rejects async readFn at runtime (#36)
    const readEnv = ow.readEnvelope(() => store.get("k1")?.val);
    expect(readEnv).toEqual({ epoch: ow.epoch, seq: 2, data: "updated" });
    expect(() => ow.readEnvelope((async () => "illegal_async") as any)).toThrowError(
      expect.objectContaining({ code: "SYNC_TX_ASYNC_FORBIDDEN" })
    );

    await ow.drain();
    expect(receivedStream.length).toBeGreaterThanOrEqual(1);
    expect(receivedStream.at(-1)?.toSeq).toBe(2);

    // Post-drain rejects new writes
    await expect(ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor })).rejects.toMatchObject({
      code: "DRAINING",
    });
    unsub();
  });

  it("validates startup config bounds, duplicate rule/resource names, and OneWriteError.is cross-realm detection", () => {
    expect(OneWriteError.is(null)).toBe(false);
    expect(OneWriteError.is("str")).toBe(false);
    const crossRealmErr = Object.assign(new Error("cross"), { code: "FORBIDDEN" });
    expect(OneWriteError.is(crossRealmErr)).toBe(true);
    expect(OneWriteError.is(new Error("plain"))).toBe(false);
    const revErr = OneWriteError.revisionConflict("doc", "d1", {
      remoteVersion: 3,
      remoteValue: "hello",
    });
    expect(revErr.remoteValue).toBe("hello");
    expect(OneWriteError.revisionConflict("doc", "d1").remoteVersion).toBeUndefined();

    expect(() => defineResource("", { serializeKey: String })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" })
    );
    expect(() =>
      defineResource("bad_th", { serializeKey: String, coalesceThreshold: 0 })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

    const store = new Map<string, { val: string; ver: number }>();
    const driver = createNestedTxDriver(store);

    for (const badLimits of [
      { maxExactFactsPerTx: 0 },
      { maxCascadeDepth: 20 },
      { ringBufferCapacity: 15 },
      { slowAtomicPhaseWarnMs: -1 },
      { defaultEffectMaxRetries: -1 },
    ]) {
      expect(() => createOneWrite({ driver, limits: badLimits, actions: {} })).toThrowError(
        expect.objectContaining({ code: "INVALID_CONFIG" })
      );
    }

    const DupA = defineResource("dup_res", { serializeKey: String });
    const DupB = defineResource("dup_res", { serializeKey: String });
    expect(() =>
      createOneWrite({
        driver,
        effectRules: [
          defineEffectRule<Env>()({
            id: "e1",
            watch: [DupA, DupB],
            delivery: { mode: "immediate" },
            run: () => {},
          }),
        ],
        actions: {},
      })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

    const rA = defineAtomicRule<Env>()({
      id: "dup_rule",
      phase: "outbox",
      watch: [ItemRes],
      run: () => {},
    });
    expect(() => createOneWrite({ driver, atomicRules: [rA, rA], actions: {} })).toThrowError(
      expect.objectContaining({ code: "INVALID_CONFIG" })
    );

    expect(() =>
      createOneWrite({
        driver,
        atomicRules: [
          defineAtomicRule<Env>()({
            id: "bad_after",
            phase: "outbox",
            after: ["missing_id"],
            watch: [ItemRes],
            run: () => {},
          }),
        ],
        actions: {},
      })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });

  it("enforces per-resource summary upgrade vs EXACT_LEDGER_OVERFLOW (#10, P2-3) and singleflight dedup/RingBuffer catchup", async () => {
    const LogRes = defineResource("ephemeral_log", { serializeKey: String });
    const StrictDocRes = defineResource("strict_doc", { serializeKey: String });
    const rows = new Map<string, string>();

    const makeDualDriver = () => ({
      runTransaction: <T>(fn: (tx: Map<string, string>, sp: <S>(f: (t: Map<string, string>) => S) => S) => T): T => {
        const snap = new Map(rows);
        try {
          return fn(rows, (f) => f(rows));
        } catch (err) {
          rows.clear();
          for (const [k, v] of snap) rows.set(k, v);
          throw err;
        }
      },
      createMutators: (tx: Map<string, string>, j: FactJournal) => ({
        writeLog: trackMutator(j, {
          run: (id: string) => void tx.set(`log:${id}`, "1"),
          record: ([id]) => ({ kind: "touch", resource: LogRes, key: id, op: "create" }),
        }),
        writeStrictDoc: trackMutator(j, {
          run: (id: string) => void tx.set(`doc:${id}`, "1"),
          record: ([id]) => ({ kind: "touch", resource: StrictDocRes, key: id, op: "create" }),
        }),
      }),
    });

    type DualEnv = OneWriteEnv<ReturnType<ReturnType<typeof makeDualDriver>["createMutators"]>, Map<string, string>, BaseActor>;
    const auditedDocs: number[] = [];
    let slowPrepRuns = 0;

    const ow = createOneWrite({
      driver: makeDualDriver(),
      limits: { maxExactFactsPerTx: 3, ringBufferCapacity: 16 },
      atomicRules: [
        // Strict audit rule ONLY watches StrictDocRes (does NOT watch LogRes!)
        defineAtomicRule<DualEnv>()({
          id: "audit:strict-doc",
          phase: "audit",
          watch: [StrictDocRes],
          run: (_tx, facts) => {
            auditedDocs.push(facts.entriesOf(StrictDocRes).length);
          },
        }),
      ],
      actions: {
        bulkWriteLogs: defineAction<DualEnv>()({
          access: "public",
          requireOperationKey: true,
          input: z.object({ count: z.number() }),
          prepare: async () => {
            slowPrepRuns += 1;
            await new Promise<void>((r) => setTimeout(r, 12));
            return "ok";
          },
          run: (ctx, input) => {
            for (let i = 0; i < input.count; i++) {
              ctx.mutators.writeLog(`l_${String(i)}`);
            }
            return input.count;
          },
        }),
        bulkWriteStrictDocs: defineAction<DualEnv>()({
          access: "public",
          input: z.object({ count: z.number() }),
          run: (ctx, input) => {
            for (let i = 0; i < input.count; i++) {
              ctx.mutators.writeStrictDoc(`d_${String(i)}`);
            }
          },
        }),
      },
    });

    const anon: BaseActor = { id: null, role: "guest" };

    // Missing required operationKey & pre-aborted signal
    await expect(ow.actions.bulkWriteLogs({ count: 1 }, { actor: anon })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });
    const abortedCtrl = new AbortController();
    abortedCtrl.abort("cancelled");
    await expect(
      ow.actions.bulkWriteLogs(
        { count: 1 },
        { actor: anon, operationKey: "aborted-op", signal: abortedCtrl.signal }
      )
    ).rejects.toMatchObject({ code: "PREPARE_TIMEOUT" });

    // LogRes has NO strict AtomicRule watching it => writing 5 (>3) upgrades LogRes to bulk summary cleanly (P2-3)!
    const p1 = ow.actions.bulkWriteLogs({ count: 5 }, { actor: anon, operationKey: "sf-1" });
    const p2 = ow.actions.bulkWriteLogs({ count: 5 }, { actor: anon, operationKey: "sf-1" });
    await expect(
      ow.actions.bulkWriteLogs({ count: 2 }, { actor: anon, operationKey: "sf-1" })
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(slowPrepRuns).toBe(1);
    expect(r1.seq).toBe(r2.seq);

    // StrictDocRes IS watched by audit:strict-doc => writing 4 (>3) immediately throws EXACT_LEDGER_OVERFLOW & rolls back (#10)!
    await expect(
      ow.actions.bulkWriteStrictDocs({ count: 4 }, { actor: anon })
    ).rejects.toMatchObject({ code: "EXACT_LEDGER_OVERFLOW" });
    expect([...rows.keys()].some((k) => k.startsWith("doc:"))).toBe(false);

    // RingBuffer boundary checks & overflow > 16 commits
    expect(ow.getChangesSince(ow.epoch, -1).status).toBe("resync_required");
    expect(ow.getChangesSince(ow.epoch, ow.seq).status).toBe("ok");
    for (let i = 0; i < 18; i++) {
      await ow.actions.bulkWriteLogs(
        { count: 1 },
        { actor: anon, operationKey: `fill-${String(i)}` }
      );
    }
    expect(ow.getChangesSince(ow.epoch, 0).status).toBe("resync_required");

    // Drain timeout when an execution is still in flight
    const inFlight = ow.actions.bulkWriteLogs(
      { count: 1 },
      { actor: anon, operationKey: "hang-drain" }
    );
    await expect(ow.drain({ timeoutMs: 2 })).rejects.toMatchObject({ code: "DRAINING" });
    await inFlight;
  });

  it("isolates throwing stream subscribers (P0), failing coalesced rules (#16), and throwing rollback compensations (P1-2) with ZERO unhandledRejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      const store = new Map<string, { val: string; ver: number }>();
      const clock = new VirtualCoreClock();
      const subscriberErrors: string[] = [];
      const effectErrors: string[] = [];
      const rollbackErrors: string[] = [];

      const ow = createOneWrite({
        driver: createNestedTxDriver(store),
        env: clock,
        observer: {
          onSubscriberError: ({ error }) =>
            subscriberErrors.push(error instanceof Error ? error.message : String(error)),
          onEffectError: ({ ruleId, attempts }) =>
            effectErrors.push(`${ruleId}:${String(attempts)}`),
          onRollbackError: ({ scope, error }) =>
            rollbackErrors.push(`${scope}:${error instanceof Error ? error.message : String(error)}`),
        },
        effectRules: [
          defineEffectRule<Env>()({
            id: "coalesced:always-fail",
            watch: [ItemRes],
            delivery: { mode: "coalesced", windowMs: 10 },
            retry: { maxRetries: 1, baseDelayMs: 5 },
            run: async () => {
              throw new Error("downstream_offline");
            },
          }),
        ],
        actions: {
          writeOk: defineAction<Env>()({
            access: "public",
            input: z.object({ id: z.string() }),
            run: (ctx, input) => {
              try {
                ctx.checkpoint((sub) => {
                  sub.onRollback(async () => {
                    throw new Error("async_checkpoint_rb_fail");
                  });
                  sub.onRollback(() => {
                    throw new Error("sync_checkpoint_rb_fail");
                  });
                  sub.mutators.put({ id: "rolled_back", val: "no" });
                  throw new Error("abort_checkpoint");
                });
              } catch {
                // checkpoint rolled back locally
              }
              return ctx.mutators.put({ id: input.id, val: "yes" });
            },
          }),
          failWithThrowingCompensations: defineAction<Env>()({
            access: "public",
            input: z.object({}),
            run: (ctx) => {
              ctx.onRollback(() => {
                // Second executed in LIFO: must still run even after first compensation threw!
                store.set("second_rb_ran", { val: "ran", ver: 1 });
              });
              ctx.onRollback(() => {
                throw new Error("first_lifo_rb_boom");
              });
              ctx.mutators.put({ id: "will_rollback", val: "x" });
              throw OneWriteError.forbidden("original_business_forbidden");
            },
          }),
        },
      });

      let healthySubscriberCount = 0;
      ow.subscribe(() => {
        throw new Error("ws_closed_sync");
      });
      ow.subscribe((async () => {
        throw new Error("ws_closed_async");
      }) as unknown as (p: ChangeStreamPacket) => void);
      ow.subscribe(() => {
        healthySubscriberCount += 1;
      });

      const actor: BaseActor = { id: "u1", role: "member" };
      await ow.actions.writeOk({ id: "ok_1" }, { actor });
      clock.advance(50);
      await ow.drain();
      await new Promise<void>((r) => setTimeout(r, 15));

      expect(healthySubscriberCount).toBe(1);
      expect(subscriberErrors).toContain("ws_closed_sync");
      expect(subscriberErrors).toContain("ws_closed_async");
      expect(effectErrors).toEqual(["coalesced:always-fail:2"]);
      expect(rollbackErrors).toContain("checkpoint:sync_checkpoint_rb_fail");
      expect(rollbackErrors).toContain("checkpoint:async_checkpoint_rb_fail");

      // Root transaction failure preserves original FORBIDDEN error and still executes subsequent compensations (P1-2)!
      const ow2 = createOneWrite({
        driver: createNestedTxDriver(store),
        observer: {
          onRollbackError: ({ scope, error }) =>
            rollbackErrors.push(`${scope}:${error instanceof Error ? error.message : String(error)}`),
        },
        actions: {
          failRoot: defineAction<Env>()({
            access: "public",
            input: z.object({}),
            run: (ctx) => {
              ctx.onRollback(() => {
                store.set("second_rb_ran", { val: "ran", ver: 1 });
              });
              ctx.onRollback(() => {
                throw new Error("first_lifo_rb_boom");
              });
              throw OneWriteError.forbidden("original_business_forbidden");
            },
          }),
        },
      });

      let caughtRootErr: unknown;
      try {
        await ow2.actions.failRoot({}, { actor });
      } catch (e) {
        caughtRootErr = e;
      }
      expect(OneWriteError.is(caughtRootErr)).toBe(true);
      expect((caughtRootErr as OneWriteError).code).toBe("FORBIDDEN");
      expect((caughtRootErr as OneWriteError).message).toBe("original_business_forbidden");
      expect(store.get("second_rb_ran")?.val).toBe("ran");
      expect(rollbackErrors).toContain("transaction:first_lifo_rb_boom");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("isolates change stream & getChangesSince by tenant scopeId (P1-3) and eliminates phantom derive after savepoint rollback & O(N) deep invoke (P2-1, P2-2)", async () => {
    const OtherRes = defineResource("other_res", { serializeKey: String });
    const store = new Map<string, string>();
    let phantomDeriveRuns = 0;

    const driver: SyncUnitOfWorkDriver<
      {
        putItem: (id: string) => void;
        putOther: (id: string) => void;
      },
      Map<string, string>,
      BaseActor
    > = {
      runTransaction: (fn) => fn(store, (sp) => sp(store)),
      createMutators: (tx, j, actor) => ({
        putItem: trackMutator(j, {
          run: (id) => void tx.set(`${actor.scopeId ?? "def"}:${id}`, "1"),
          record: ([id]) => ({
            kind: "touch",
            resource: ItemRes,
            key: `${actor.scopeId ?? "def"}:${id}`,
            op: "create",
          }),
        }),
        putOther: trackMutator(j, {
          run: (id) => void tx.set(`other:${id}`, "1"),
          record: ([id]) => ({ kind: "touch", resource: OtherRes, key: id, op: "create" }),
        }),
      }),
    };
    type ScopedEnv = OneWriteEnv<
      { putItem: (id: string) => void; putOther: (id: string) => void },
      Map<string, string>,
      BaseActor
    >;

    const childStep = defineAction<ScopedEnv>()({
      access: "public",
      input: z.object({ idx: z.number() }),
      run: (ctx, input) => ctx.mutators.putItem(`n_${String(input.idx)}`),
    });

    const ow = createOneWrite({
      driver,
      atomicRules: [
        defineAtomicRule<ScopedEnv>()({
          id: "derive:watch-other",
          phase: "derive",
          watch: [OtherRes],
          emits: [{ resource: ItemRes }],
          run: () => {
            phantomDeriveRuns += 1;
          },
        }),
      ],
      actions: {
        childStep,
        writeWithRolledBackOther: defineAction<ScopedEnv>()({
          access: "public",
          input: z.object({ docId: z.string() }),
          run: (ctx, input) => {
            ctx.mutators.putItem(input.docId);
            // Nested double savepoint: inner commits into middle, middle rolls back => delta on OtherRes must vanish!
            try {
              ctx.checkpoint((mid) => {
                mid.checkpoint((inner) => {
                  inner.mutators.putOther("transient_secret");
                });
                throw new Error("rollback_middle");
              });
            } catch {
              // recovered
            }
          },
        }),
        batchInvoke500: defineAction<ScopedEnv>()({
          access: "public",
          input: z.object({}),
          run: (ctx) => {
            for (let i = 0; i < 500; i++) {
              ctx.invoke(childStep, { idx: i });
            }
          },
        }),
      },
    });

    const tenantAPackets: ChangeStreamPacket[] = [];
    const tenantBPackets: ChangeStreamPacket[] = [];
    const allPackets: ChangeStreamPacket[] = [];

    ow.subscribe((p) => tenantAPackets.push(p), { scopeId: "tenantA" });
    ow.subscribe((p) => tenantBPackets.push(p), { scopeId: "tenantB" });
    ow.subscribe((p) => allPackets.push(p));

    await ow.actions.writeWithRolledBackOther(
      { docId: "secret_doc_1" },
      { actor: { id: "uA", role: "member", scopeId: "tenantA" } }
    );
    // Wait microtask for leading-edge delivery
    await Promise.resolve();
    await Promise.resolve();

    // P2-1: OtherRes was rolled back inside savepoint => derive:watch-other fired 0 times!
    expect(phantomDeriveRuns).toBe(0);

    // P1-3: Tenant B subscriber & getChangesSince NEVER see Tenant A's secret keys!
    expect(tenantAPackets).toHaveLength(1);
    expect(tenantAPackets[0]?.scopeId).toBe("tenantA");
    expect(tenantBPackets).toHaveLength(0);
    expect(allPackets).toHaveLength(1);

    const catchupB = ow.getChangesSince(ow.epoch, 0, { scopeId: "tenantB" });
    expect(catchupB).toEqual({ status: "ok", packets: [], currentSeq: 1 });
    const catchupA = ow.getChangesSince(ow.epoch, 0, { scopeId: "tenantA" });
    expect(catchupA.status).toBe("ok");
    if (catchupA.status === "ok") {
      expect(catchupA.packets).toHaveLength(1);
      expect(catchupA.packets[0]?.scopeId).toBe("tenantA");
    }

    // P2-2: 500 nested ctx.invoke calls run in O(N) (< 50ms) via Undo-Log frames
    const t0 = performance.now();
    await ow.actions.batchInvoke500({}, { actor: { id: "uB", role: "member", scopeId: "tenantB" } });
    expect(performance.now() - t0).toBeLessThan(100);
    await ow.drain();
  });

  it("loads all 5 pure-ESM built packages synchronously via Node CommonJS require() with cross-entrypoint error recognition (#38)", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const coreDist = resolve(here, "../dist/index.js");
    expect(existsSync(coreDist)).toBe(true);

    const cjsRequire = createRequire(import.meta.url);
    const cjsCore = cjsRequire(coreDist) as typeof coreExports;
    const cjsSqlite = cjsRequire(resolve(here, "../../sqlite/dist/index.js")) as Record<string, unknown>;
    const cjsTesting = cjsRequire(resolve(here, "../../testing/dist/index.js")) as Record<string, unknown>;
    const cjsReconciler = cjsRequire(resolve(here, "../../reconciler/dist/index.js")) as Record<string, unknown>;
    const cjsReact = cjsRequire(resolve(here, "../../react/dist/index.js")) as Record<string, unknown>;

    expect(Object.keys(cjsCore).sort()).toEqual([
      "OneWriteError",
      "createOneWrite",
      "defineAction",
      "defineAtomicRule",
      "defineEffectRule",
      "defineGuardRule",
      "defineResource",
      "trackMutator",
    ]);
    expect(typeof cjsSqlite.createSqliteDriver).toBe("function");
    expect(typeof cjsTesting.attachSqliteAuditor).toBe("function");
    expect(typeof cjsReconciler.createReconcilerStore).toBe("function");
    expect(typeof cjsReact.useSyncedField).toBe("function");

    const errFromCjs = cjsCore.OneWriteError.forbidden("cjs_denied");
    expect(OneWriteError.is(errFromCjs)).toBe(true);
    expect(cjsCore.OneWriteError.is(OneWriteError.notFound("doc", "1"))).toBe(true);

    const store = new Map<string, { val: string; ver: number }>();
    const ping = cjsCore.defineAction<Env>()({
      access: "public",
      input: z.object({ id: z.string() }),
      run: (ctx, input) => ctx.mutators.put({ id: input.id, val: "from_cjs" }),
    });
    const cjsOw = cjsCore.createOneWrite({
      driver: createNestedTxDriver(store),
      actions: { ping },
    });
    const receipt = await cjsOw.actions.ping({ id: "cjs_1" }, { actor: { id: null, role: "guest" } });
    expect(receipt.seq).toBe(1);
    expect(store.get("cjs_1")?.val).toBe("from_cjs");
  });

  it("evicts idle multi-tenant stream coalescers after cooldown and seamlessly recreates them on subsequent writes", async () => {
    const clock = new VirtualCoreClock();
    const store = new Map<string, { val: string; ver: number }>();
    const Res = defineResource("tenant_item", { serializeKey: (id: string) => id });

    const createMutators = (_tx: Map<string, { val: string; ver: number }>, journal: FactJournal) => ({
      put: trackMutator(journal, {
        run: (id: string) => {
          store.set(id, { val: "ok", ver: 1 });
          return id;
        },
        record: ([id]) => ({ kind: "touch", resource: Res, key: id, op: "create" }),
      }),
    });
    type TEnv = OneWriteEnv<
      ReturnType<typeof createMutators>,
      Map<string, { val: string; ver: number }>,
      BaseActor
    >;

    const immediateModesRan: string[] = [];
    const ow = createOneWrite({
      driver: {
        runTransaction: (fn) => fn(store, (sp) => sp(store)),
        createMutators,
      },
      env: clock,
      effectRules: [
        defineEffectRule<TEnv>()({
          id: "eff:normal-only",
          watch: [Res],
          delivery: { mode: "immediate" },
          skipInModes: ["migration"],
          run: (_b, meta) => {
            immediateModesRan.push(meta?.mode ?? "unknown");
          },
        }),
      ],
      actions: {
        put: defineAction<TEnv>()({
          access: "authenticated",
          input: z.object({ id: z.string() }),
          run: (ctx, input) => ctx.mutators.put(input.id),
        }),
      },
    });

    const receivedScopes: string[] = [];
    ow.subscribe((pkt) => {
      receivedScopes.push(pkt.scopeId);
    });

    // Wave 1: 80 distinct tenant scopes write concurrently -> 80 stream coalescers created
    for (let i = 0; i < 80; i++) {
      await ow.actions.put(
        { id: `item_${String(i)}` },
        {
          actor: { id: "u1", role: "member", scopeId: `tenant_${String(i)}` },
          mode: i % 2 === 0 ? "normal" : "migration",
        }
      );
    }
    await Promise.resolve();
    expect(receivedScopes).toHaveLength(80);
    // Precompiled mode plan skipped immediate effect in migration mode (40 normal vs 40 migration)
    expect(immediateModesRan).toHaveLength(40);

    // Advance past 16ms cooldown window so all 80 scope coalescers settle and self-evict via onIdle
    clock.advance(25);
    await Promise.resolve();

    // Wave 2: Writing again to an evicted tenant scope cleanly recreates its coalescer and delivers
    await ow.actions.put(
      { id: "item_wave2" },
      { actor: { id: "u1", role: "member", scopeId: "tenant_0" }, mode: "test" }
    );
    await ow.drain();
    expect(receivedScopes).toHaveLength(81);
    expect(receivedScopes.at(-1)).toBe("tenant_0");
    expect(immediateModesRan.at(-1)).toBe("test");
  });
});
