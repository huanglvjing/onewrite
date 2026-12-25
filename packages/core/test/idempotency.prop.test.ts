import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createOneWrite,
  defineAction,
  defineEffectRule,
  defineResource,
  OneWriteError,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
  type RuntimeEnvironment,
  type StoredIdempotencyRecord,
  type SyncIdempotencyStore,
  type SyncUnitOfWorkDriver,
} from "../src/index.ts";

interface Actor extends BaseActor {
  readonly id: string;
  readonly role: "member";
  readonly scopeId: string;
}

class MemoryIdempotencyStore implements SyncIdempotencyStore<Map<string, bigint>> {
  readonly records: Map<string, StoredIdempotencyRecord> = new Map();
  simulateUniqueRaceWinner: StoredIdempotencyRecord | null = null;

  find(compositeKey: string, nowMs: number): StoredIdempotencyRecord | undefined {
    const rec = this.records.get(compositeKey);
    if (rec && rec.expiresAt > nowMs) {
      return rec;
    }
    return undefined;
  }

  findInTx(
    _tx: Map<string, bigint>,
    compositeKey: string,
    nowMs: number
  ): StoredIdempotencyRecord | undefined {
    return this.find(compositeKey, nowMs);
  }

  saveInTx(
    _tx: Map<string, bigint>,
    record: StoredIdempotencyRecord,
    _nowMs: number
  ): { readonly inserted: boolean } {
    if (this.simulateUniqueRaceWinner !== null) {
      this.records.set(record.compositeKey, this.simulateUniqueRaceWinner);
      this.simulateUniqueRaceWinner = null;
      return { inserted: false };
    }
    if (this.records.has(record.compositeKey)) {
      return { inserted: false };
    }
    this.records.set(record.compositeKey, record);
    return { inserted: true };
  }

  markEffectsDone(compositeKey: string): void {
    const cur = this.records.get(compositeKey);
    if (cur) {
      this.records.set(compositeKey, { ...cur, effectsDone: true });
    }
  }
}

const FolderRes = defineResource("folder", {
  serializeKey: (k: { tenantId: string; folderId: string }) => `${k.tenantId}:${k.folderId}`,
});

function createBigIntDriver(
  db: Map<string, bigint>
): SyncUnitOfWorkDriver<ReturnType<typeof makeMutators>, Map<string, bigint>, Actor> {
  return {
    runTransaction<T>(fn: (tx: Map<string, bigint>, sp: <S>(f: (t: Map<string, bigint>) => S) => S) => T): T {
      const snap = new Map(db);
      try {
        return fn(db, (f) => f(db));
      } catch (e) {
        db.clear();
        for (const [k, v] of snap) db.set(k, v);
        throw e;
      }
    },
    createMutators: makeMutators,
  };
}

function makeMutators(tx: Map<string, bigint>, journal: FactJournal, actor: Actor) {
  return {
    folders: {
      createSnowflake: trackMutator(journal, {
        run: (folderId: string) => {
          const snowflake = 9007199254740999n + BigInt(tx.size + 1);
          tx.set(`${actor.scopeId}:${folderId}`, snowflake);
          return { snowflake };
        },
        record: ([folderId]) => ({
          kind: "touch",
          resource: FolderRes,
          key: { tenantId: actor.scopeId, folderId },
          op: "create",
        }),
      }),
    },
  };
}

type Env = OneWriteEnv<ReturnType<typeof makeMutators>, Map<string, bigint>, Actor>;

const immediateEnv: RuntimeEnvironment = {
  now: () => 10_000,
  hrNow: () => 1,
  setTimeout: (cb, ms) => {
    if (ms < 1_000) {
      cb();
    }
    return 1;
  },
  clearTimeout: () => {},
  queueMicrotask: (cb) => queueMicrotask(cb),
  randomUUID: () => "ep_idem",
};

describe("Tenant-isolated Singleflight, raw-input hash, unique conflict replay & effects_done BigInt repair (#14, #15, #16)", () => {
  it("isolates tenants sharing same operationKey, preserves raw-input hash across dynamic schema defaults, and repairs failed Redis DEL on retry (#14, #15)", async () => {
    const db = new Map<string, bigint>();
    const idemStore = new MemoryIdempotencyStore();
    const purgedCacheKeys: string[] = [];
    let failRedis = true;
    let dynamicCounter = 1;
    const effectErrors: string[] = [];

    const ow = createOneWrite({
      driver: createBigIntDriver(db),
      idempotencyStore: idemStore,
      env: immediateEnv,
      observer: {
        onEffectError: (ev) => effectErrors.push(`${ev.mode}:${ev.ruleId}:${String(ev.attempts)}`),
      },
      effectRules: [
        defineEffectRule<Env>()({
          id: "effect:purge-redis",
          watch: [FolderRes],
          delivery: { mode: "immediate", onFailure: "throw" },
          retry: { maxRetries: 1, baseDelayMs: 5 },
          run: (batch) => {
            if (failRedis) {
              throw new Error("Redis connection reset");
            }
            for (const f of batch.affectedKeysOf(FolderRes)) {
              purgedCacheKeys.push(`${f.tenantId}:${f.folderId}`);
            }
          },
        }),
        defineEffectRule<Env>()({
          id: "effect:bg-coalesced",
          watch: [FolderRes],
          delivery: { mode: "coalesced", windowMs: 10 },
          retry: { maxRetries: 1, baseDelayMs: 5 },
          run: () => {
            throw new Error("WebSocket down");
          },
        }),
      ],
      actions: {
        createFolder: defineAction<Env>()({
          access: "authenticated",
          requireOperationKey: true,
          // Schema injects a dynamic value on every parse; raw-input hash must stay identical!
          input: z.object({
            folderId: z.string(),
            generatedAt: z.number().default(() => dynamicCounter++),
          }),
          run: (ctx, input) => ctx.mutators.folders.createSnowflake(input.folderId),
        }),
        optionalKeyAction: defineAction<Env>()({
          access: "authenticated",
          input: z.object({ folderId: z.string() }),
          run: (ctx, input) => ctx.mutators.folders.createSnowflake(input.folderId),
        }),
      },
    });

    const tenantA: Actor = { id: "u1", role: "member", scopeId: "tenantA" };
    const tenantB: Actor = { id: "u2", role: "member", scopeId: "tenantB" };

    // Missing required operationKey throws VALIDATION_ERROR
    await expect(
      ow.actions.createFolder({ folderId: "f1" }, { actor: tenantA })
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // 1st attempt: DB commits BigInt snowflake, Redis DEL fails -> throws EFFECT_EXECUTION_FAILED (committed: true)
    let caughtErr: unknown;
    try {
      await ow.actions.createFolder(
        { folderId: "f1" },
        { actor: tenantA, operationKey: "op_shared" }
      );
    } catch (e) {
      caughtErr = e;
    }
    expect(OneWriteError.is(caughtErr)).toBe(true);
    expect(caughtErr).toMatchObject({
      code: "EFFECT_EXECUTION_FAILED",
      committed: true,
    });
    expect(db.has("tenantA:f1")).toBe(true); // DB committed!
    expect(purgedCacheKeys).toHaveLength(0);

    // Without operationKey, onFailure: "throw" safely degrades to effectWarnings instead of inducing duplicate write!
    const warnReceipt = await ow.actions.optionalKeyAction({ folderId: "f_no_key" }, { actor: tenantA });
    expect(warnReceipt.effectWarnings).toHaveLength(1);

    // Now Redis recovers -> Tenant A retries same operationKey: skips DB write, restores structured TKey, purges Redis, returns BigInt!
    failRedis = false;
    const repaired = await ow.actions.createFolder(
      { folderId: "f1" },
      { actor: tenantA, operationKey: "op_shared" }
    );
    expect(repaired.idempotentReplay).toBe(true);
    expect(typeof repaired.data.snowflake).toBe("bigint");
    expect(purgedCacheKeys).toEqual(["tenantA:f1"]);
    expect(db.size).toBe(2); // No duplicate DB insert!

    // Tenant B using the EXACT SAME "op_shared" is isolated in its own scope!
    const tenantBRes = await ow.actions.createFolder(
      { folderId: "f1" },
      { actor: tenantB, operationKey: "op_shared" }
    );
    expect(tenantBRes.idempotentReplay).toBe(false);
    expect(db.has("tenantB:f1")).toBe(true);

    // Same tenant reusing "op_shared" with different payload throws IDEMPOTENCY_PAYLOAD_MISMATCH
    await expect(
      ow.actions.createFolder(
        { folderId: "DIFFERENT" },
        { actor: tenantA, operationKey: "op_shared" }
      )
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_PAYLOAD_MISMATCH" });

    // Drain flushes coalesced effects; failing coalesced rule routed to observer.onEffectError without UnhandledRejection!
    await ow.drain();
    expect(effectErrors.some((e) => e.startsWith("coalesced:effect:bg-coalesced:2"))).toBe(true);
  });

  it("rolls back duplicate business write and replays winner receipt when saveInTx hits unique constraint race (#14)", async () => {
    const db = new Map<string, bigint>();
    const idemStore = new MemoryIdempotencyStore();

    const ow = createOneWrite({
      driver: createBigIntDriver(db),
      idempotencyStore: idemStore,
      env: immediateEnv,
      actions: {
        create: defineAction<Env>()({
          access: "authenticated",
          input: z.object({ folderId: z.string() }),
          run: (ctx, input) => ctx.mutators.folders.createSnowflake(input.folderId),
        }),
      },
    });

    const actor: Actor = { id: "u1", role: "member", scopeId: "t1" };
    // Seed a real winner record first via one key, then transplant it onto race key
    await ow.actions.create({ folderId: "f_win" }, { actor, operationKey: "seed_key" });
    const seedRec = idemStore.records.get("t1::create::seed_key")!;
    db.clear();

    idemStore.simulateUniqueRaceWinner = {
      ...seedRec,
      compositeKey: "t1::create::race_key",
    };

    const raceOutcome = await ow.actions.create(
      { folderId: "f_win" },
      { actor, operationKey: "race_key" }
    );
    expect(raceOutcome.idempotentReplay).toBe(true);
    // Loser's duplicate write into db was rolled back!
    expect(db.size).toBe(0);
  });
});
