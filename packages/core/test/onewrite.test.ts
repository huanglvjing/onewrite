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

    // Synchronous readEnvelope returns exact current seq
    const readEnv = ow.readEnvelope(() => store.get("k1")?.val);
    expect(readEnv).toEqual({ epoch: ow.epoch, seq: 2, data: "updated" });

    await ow.drain();
    expect(receivedStream.length).toBeGreaterThanOrEqual(1);
    expect(receivedStream.at(-1)?.toSeq).toBe(2);

    // Post-drain rejects new writes
    await expect(ow.actions.pinnedUpdate({ id: "k1", hangMs: 0 }, { actor })).rejects.toMatchObject({
      code: "DRAINING",
    });
    unsub();
  });

  it("covers config/resource validation, singleflight dedup & mismatch, ringBuffer overflow, bulk summary upgrade, aspect/op/outbox rules, and drain timeout", async () => {
    // 1. OneWriteError.is edge cases & snapshot options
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

    // 2. Resource & CoreLimits config validation errors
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
      expect(() =>
        createOneWrite({
          driver,
          limits: badLimits,
          actions: {},
        })
      ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
    }

    // Duplicate resource name with distinct descriptor & missing access policy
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

    // Duplicate AtomicRule id & unknown `after` dependency
    const rA = defineAtomicRule<Env>()({
      id: "dup_rule",
      phase: "outbox",
      watch: [ItemRes],
      run: () => {},
    });
    expect(() =>
      createOneWrite({ driver, atomicRules: [rA, rA], actions: {} })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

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

    // 3. Singleflight concurrent deduplication & payload mismatch, defaultCoreEnv, bulk summary upgrade, outbox, and RingBuffer overflow
    const outboxLogs: boolean[] = [];
    let slowPrepRuns = 0;

    const ow = createOneWrite({
      driver,
      limits: {
        maxExactFactsPerTx: 3,
        ringBufferCapacity: 16,
      },
      atomicRules: [
        defineAtomicRule<Env>()({
          id: "outbox:summary-capable",
          phase: "outbox",
          watch: [ItemRes],
          ops: ["create", "update"],
          watchAspects: ["content"],
          allowBulkSummary: true,
          run: (_tx, facts) => {
            outboxLogs.push(facts.isBulkSummary(ItemRes));
          },
        }),
      ],
      actions: {
        reqKeyWrite: defineAction<Env>()({
          access: "public",
          requireOperationKey: true,
          input: z.object({ count: z.number() }),
          prepare: async () => {
            slowPrepRuns += 1;
            await new Promise<void>((r) => setTimeout(r, 15));
            return "ok";
          },
          run: (ctx, input) => {
            for (let i = 0; i < input.count; i++) {
              ctx.mutators.put({ id: `b_${String(i)}`, val: "v" });
            }
            return input.count;
          },
        }),
      },
    });

    const anon: BaseActor = { id: null, role: "guest" };

    // Missing required operationKey rejected
    await expect(ow.actions.reqKeyWrite({ count: 1 }, { actor: anon })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
    });

    // Pre-aborted AbortSignal rejected before prepare
    const abortedCtrl = new AbortController();
    abortedCtrl.abort("cancelled");
    await expect(
      ow.actions.reqKeyWrite(
        { count: 1 },
        { actor: anon, operationKey: "aborted-op", signal: abortedCtrl.signal }
      )
    ).rejects.toMatchObject({ code: "PREPARE_TIMEOUT" });

    // Concurrent singleflight deduplication + mismatched payload rejection
    const p1 = ow.actions.reqKeyWrite({ count: 5 }, { actor: anon, operationKey: "sf-1" });
    const p2 = ow.actions.reqKeyWrite({ count: 5 }, { actor: anon, operationKey: "sf-1" });
    await expect(
      ow.actions.reqKeyWrite({ count: 2 }, { actor: anon, operationKey: "sf-1" })
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(slowPrepRuns).toBe(1);
    expect(res1.seq).toBe(res2.seq);
    // Because count=5 > maxExactFactsPerTx=3 and allowBulkSummary=true, journal upgraded to bulk summary!
    expect(outboxLogs).toEqual([true]);

    // RingBuffer boundary checks & overflow > 16 commits
    expect(ow.getChangesSince(ow.epoch, -1).status).toBe("resync_required");
    expect(ow.getChangesSince(ow.epoch, ow.seq)).toEqual({ status: "ok", packets: [] });

    for (let i = 0; i < 18; i++) {
      await ow.actions.reqKeyWrite(
        { count: 1 },
        { actor: anon, operationKey: `fill-${String(i)}` }
      );
    }
    expect(ow.getChangesSince(ow.epoch, 0).status).toBe("resync_required");

    // Drain timeout when an execution is still in flight
    const inFlight = ow.actions.reqKeyWrite(
      { count: 1 },
      { actor: anon, operationKey: "hang-drain" }
    );
    await expect(ow.drain({ timeoutMs: 2 })).rejects.toMatchObject({ code: "DRAINING" });
    await inFlight;
  });

  it("loads all 5 pure-ESM built packages synchronously via Node CommonJS require() with cross-entrypoint error recognition (#38)", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const coreDist = resolve(here, "../dist/index.js");
    if (!existsSync(coreDist)) {
      return;
    }
    const cjsRequire = createRequire(import.meta.url);
    const cjsCore = cjsRequire(coreDist) as typeof coreExports;
    const cjsSqlite = cjsRequire(resolve(here, "../../sqlite/dist/index.js")) as Record<string, unknown>;
    const cjsTesting = cjsRequire(resolve(here, "../../testing/dist/index.js")) as Record<string, unknown>;
    const cjsReconciler = cjsRequire(resolve(here, "../../reconciler/dist/index.js")) as Record<string, unknown>;
    const cjsReact = cjsRequire(resolve(here, "../../react/dist/index.js")) as Record<string, unknown>;

    // Strictly 8 runtime exports on @onewrite/core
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

    // Cross-entrypoint Symbol.for("@onewrite/error") brand interoperability between ESM import & CJS require()
    const errFromCjs = cjsCore.OneWriteError.forbidden("cjs_denied");
    expect(OneWriteError.is(errFromCjs)).toBe(true);
    expect(cjsCore.OneWriteError.is(OneWriteError.notFound("doc", "1"))).toBe(true);

    // Functional write execution through CJS-loaded entry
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
});
