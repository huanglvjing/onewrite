import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineResource,
  OneWriteError,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
} from "@onewrite/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
  type SyncSqlStatement,
} from "../src/index.ts";

interface TestActor extends BaseActor {
  readonly id: string;
  readonly role: "admin" | "member";
  readonly scopeId: string;
}

function wrapAsBunSqliteSimulator(rawDb: DatabaseSync): SyncSqlDatabase {
  return {
    exec(sql: string): void {
      rawDb.exec(sql);
    },
    prepare(sql: string): SyncSqlStatement {
      const stmt = rawDb.prepare(sql);
      const assertNoUndefined = (params: unknown[]): void => {
        for (const p of params) {
          if (p === undefined) {
            throw new TypeError("SQLite binding parameter must not be undefined");
          }
        }
      };
      return {
        run(...params: unknown[]) {
          assertNoUndefined(params);
          return stmt.run(...(params as any[]));
        },
        get(...params: unknown[]) {
          assertNoUndefined(params);
          const row = stmt.get(...(params as any[]));
          return row === undefined ? null : row;
        },
        all(...params: unknown[]) {
          assertNoUndefined(params);
          return stmt.all(...(params as any[]));
        },
      };
    },
  };
}

/**
 * 完整可复用的 SQLite 驱动与幂等存储验证套件：
 * 同时在 Node `node:sqlite`、`bun:sqlite` 行为模拟器、以及真实 Bun 原生 `bun:sqlite` 上执行 (#14, #15, #20)
 */
async function executeFullDriverAndIdempotencySuite(db: SyncSqlDatabase): Promise<void> {
  db.exec(`
    CREATE TABLE items (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      PRIMARY KEY (tenant_id, id)
    );
  `);

  const ItemRes = defineResource("item", {
    serializeKey: (k: { tenantId: string; id: string }) => `${k.tenantId}:${k.id}`,
  });

  function createMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: TestActor) {
    return {
      insertItem: trackMutator(journal, {
        run: (p: { id: string; title: string }) => {
          tx.prepare("INSERT INTO items (tenant_id, id, title) VALUES (?, ?, ?)").run(
            actor.scopeId,
            p.id,
            p.title
          );
          return { snowflakeId: 9007199254740993n };
        },
        record: ([p]) => ({
          kind: "touch",
          resource: ItemRes,
          key: { tenantId: actor.scopeId, id: p.id },
          op: "create",
        }),
      }),
    };
  }

  type Env = OneWriteEnv<ReturnType<typeof createMutators>, SyncSqlDatabase, TestActor>;
  const store = createSqliteIdempotencyStore(db, { expiredCleanupBatchSize: 2 });
  const driver = createSqliteDriver(db, createMutators);

  let failCacheOnce = true;
  const purgedKeys: string[] = [];

  const createBatchAction = defineAction<Env>()({
    access: "authenticated",
    input: z.object({ primaryId: z.string(), optionalBadId: z.string().optional() }),
    run: (ctx, input) => {
      const res = ctx.mutators.insertItem({ id: input.primaryId, title: "Good" });
      if (input.optionalBadId) {
        try {
          ctx.checkpoint((sub) => {
            sub.mutators.insertItem({ id: input.optionalBadId!, title: "WillRollback" });
            throw new Error("Simulated savepoint failure");
          });
        } catch {
          // Partially rolled back via SQLite SAVEPOINT!
        }
      }
      return res;
    },
  });

  const ow = createOneWrite({
    driver,
    idempotencyStore: store,
    effectRules: [
      defineEffectRule<Env>()({
        id: "effect:purge-cache",
        watch: [ItemRes],
        delivery: { mode: "immediate", onFailure: "throw" },
        retry: { maxRetries: 0 },
        run: async (batch) => {
          if (failCacheOnce) {
            failCacheOnce = false;
            throw new Error("Redis connection reset");
          }
          for (const k of batch.affectedKeysOf(ItemRes)) {
            purgedKeys.push(`${k.tenantId}:${k.id}`);
          }
        },
      }),
    ],
    actions: {
      "item.createBatch": createBatchAction,
    },
  });

  const actor: TestActor = { id: "u1", role: "admin", scopeId: "t1" };

  // 1. First call: primaryId commits, optionalBadId savepoint rolls back, Redis fails -> throws EFFECT_EXECUTION_FAILED with committed: true
  let firstErr: unknown;
  try {
    await ow.actions["item.createBatch"](
      { primaryId: "i1", optionalBadId: "i_bad" },
      { actor, operationKey: "op-bigint-1" }
    );
  } catch (e: unknown) {
    firstErr = e;
  }
  expect(OneWriteError.is(firstErr)).toBe(true);
  expect((firstErr as OneWriteError).code).toBe("EFFECT_EXECUTION_FAILED");
  expect((firstErr as OneWriteError).committed).toBe(true);

  const rowsAfterFirst = db.prepare("SELECT id FROM items").all();
  expect(rowsAfterFirst).toEqual([{ id: "i1" }]);
  expect(purgedKeys).toEqual([]);

  // 2. Retry with same operationKey: repairs pending immediate effect without re-inserting, restores BigInt & structured TKey!
  const replayReceipt = await ow.actions["item.createBatch"](
    { primaryId: "i1", optionalBadId: "i_bad" },
    { actor, operationKey: "op-bigint-1" }
  );
  expect(replayReceipt.idempotentReplay).toBe(true);
  expect(replayReceipt.data.snowflakeId).toBe(9007199254740993n);
  expect(purgedKeys).toEqual(["t1:i1"]);

  // 3. Unique conflict { inserted: false } (#14) and batch TTL subquery cleanup (#20)
  const now = 1_000_000;
  driver.runTransaction((tx) => {
    driver.runTransaction((innerTx) => {
      const first = store.saveInTx(
        innerTx,
        {
          compositeKey: "t1::test::dup",
          payloadHash: "h1",
          receiptEncoded: "{}",
          batchEncoded: "{}",
          effectsDone: true,
          expiresAt: now + 5_000,
        },
        now
      );
      expect(first.inserted).toBe(true);

      const second = store.saveInTx(
        innerTx,
        {
          compositeKey: "t1::test::dup",
          payloadHash: "h1",
          receiptEncoded: "{}",
          batchEncoded: "{}",
          effectsDone: true,
          expiresAt: now + 5_000,
        },
        now
      );
      expect(second.inserted).toBe(false);
    });

    for (let idx = 0; idx < 3; idx++) {
      store.saveInTx(
        tx,
        {
          compositeKey: `t1::expired::${String(idx)}`,
          payloadHash: "h",
          receiptEncoded: "{}",
          batchEncoded: "{}",
          effectsDone: true,
          expiresAt: now - 10,
        },
        now - 100
      );
    }

    store.saveInTx(
      tx,
      {
        compositeKey: "t1::fresh::trigger-cleanup",
        payloadHash: "h",
        receiptEncoded: "{}",
        batchEncoded: "{}",
        effectsDone: true,
        expiresAt: now + 5_000,
      },
      now
    );
  });

  const remainingExpired = db
    .prepare(
      "SELECT COUNT(*) as cnt FROM _onewrite_idempotency WHERE composite_key LIKE 't1::expired::%'"
    )
    .get() as { cnt: number | bigint };
  expect(Number(remainingExpired.cnt)).toBe(1);

  expect(() => driver.runTransaction((() => Promise.resolve("bad")) as any)).toThrowError(
    expect.objectContaining({ code: "SYNC_TX_ASYNC_FORBIDDEN" })
  );
  expect(() =>
    driver.runTransaction((_tx, sp) => sp((() => Promise.resolve("bad")) as any))
  ).toThrowError(expect.objectContaining({ code: "SYNC_TX_ASYNC_FORBIDDEN" }));
}

describe("@onewrite/sqlite driver & persistent idempotency store (#09, #14, #15, #20)", () => {
  it("enforces WAL mode on file DB, exempts :memory:, and validates SQL identifiers", () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-sqlite-"));
    const dbPath = join(dir, "test.db");
    const fileDb = new DatabaseSync(dbPath);
    try {
      const driver = createSqliteDriver(fileDb, () => ({}));
      expect(typeof driver.runTransaction).toBe("function");
      const modeRow = fileDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe("wal");

      expect(() =>
        createSqliteIdempotencyStore(fileDb, { tableName: "bad-table-name; DROP TABLE x" })
      ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
      expect(() =>
        createSqliteDriver(fileDb, () => ({}), { savepointPrefix: "123_invalid" })
      ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
      expect(() =>
        createSqliteDriver(fileDb, () => ({}), { busyTimeoutMs: -5 })
      ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
      expect(() =>
        createSqliteIdempotencyStore(fileDb, { expiredCleanupBatchSize: -1 })
      ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
      expect(() =>
        createSqliteIdempotencyStore(fileDb, { expiredCleanupInterval: 0 })
      ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

      const nonWalStub: SyncSqlDatabase = {
        exec: () => {},
        prepare: () => ({
          run: () => ({ changes: 0 }),
          get: () => ({ journal_mode: "delete" }),
          all: () => [],
        }),
      };
      expect(() => createSqliteDriver(nonWalStub, () => ({}))).toThrowError(
        expect.objectContaining({ code: "INVALID_CONFIG" })
      );
      expect(() =>
        createSqliteDriver(nonWalStub, () => ({}), { enforceWalMode: false })
      ).not.toThrow();
    } finally {
      fileDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists all 200 exact primary keys into SQLite audit_logs while folding RingBuffer stream into WILDCARD & stripping detail (#09)", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE rows_200 (id TEXT PRIMARY KEY, val TEXT NOT NULL);
      CREATE TABLE audit_logs (pk TEXT PRIMARY KEY, secret_detail TEXT NOT NULL);
    `);
    const RowRes = defineResource("row200", { serializeKey: (id: string) => id });

    const createMutators = (tx: SyncSqlDatabase, journal: FactJournal, _actor: TestActor) => ({
      upsertRow: trackMutator(journal, {
        run: (p: { id: string; val: string }) => {
          tx.prepare("INSERT OR REPLACE INTO rows_200 (id, val) VALUES (?, ?)").run(p.id, p.val);
        },
        record: ([p]) => ({
          kind: "touch",
          resource: RowRes,
          key: p.id,
          op: "create",
          detail: { heavyBeforeAfter: `SENSITIVE_PAYLOAD_${p.id}` },
        }),
      }),
    });
    type BulkEnv = OneWriteEnv<ReturnType<typeof createMutators>, SyncSqlDatabase, TestActor>;

    const ow = createOneWrite({
      driver: createSqliteDriver(db, createMutators),
      atomicRules: [
        defineAtomicRule<BulkEnv>()({
          id: "audit:exact-200",
          phase: "audit",
          watch: [RowRes],
          run: (tx, facts) => {
            for (const entry of facts.entriesOf(RowRes)) {
              tx.prepare("INSERT INTO audit_logs (pk, secret_detail) VALUES (?, ?)").run(
                entry.key,
                JSON.stringify(entry.detail)
              );
            }
          },
        }),
      ],
      actions: {
        bulk200: defineAction<BulkEnv>()({
          access: "authenticated",
          input: z.object({}),
          run: (ctx) => {
            for (let i = 0; i < 200; i++) {
              ctx.mutators.upsertRow({ id: `pk_${String(i)}`, val: "v" });
            }
          },
        }),
      },
    });

    await ow.actions.bulk200({}, { actor: { id: "u1", role: "admin", scopeId: "t1" } });

    // 1. Audit table physically persisted ALL 200 exact primary keys (> 64 threshold)!
    const auditCnt = db.prepare("SELECT COUNT(*) as cnt FROM audit_logs").get() as { cnt: number };
    expect(Number(auditCnt.cnt)).toBe(200);

    // 2. RingBuffer batch folded >64 keys into a single WILDCARD and physically stripped `detail`!
    const catchup = ow.getChangesSince(ow.epoch, 0);
    expect(catchup.status).toBe("ok");
    if (catchup.status === "ok") {
      expect(catchup.packets).toHaveLength(1);
      expect(catchup.packets[0]?.changes).toEqual([
        { resource: "row200", kind: "wildcard", scopes: ["*"] },
      ]);
      expect(JSON.stringify(catchup.packets)).not.toContain("SENSITIVE_PAYLOAD");
    }
    db.close();
  });

  it("passes full transaction, SAVEPOINT, BigInt idempotency repair, unique race & batch TTL cleanup on node:sqlite + bun:sqlite simulator (#14, #15, #20)", async () => {
    const rawDb = new DatabaseSync(":memory:");
    try {
      await executeFullDriverAndIdempotencySuite(wrapAsBunSqliteSimulator(rawDb));
    } finally {
      rawDb.close();
    }
  });

  it("precompiles and reuses all 5 idempotency SQL statements without re-preparing on hot writes and honors expiredCleanupInterval", () => {
    const rawDb = new DatabaseSync(":memory:");
    let prepareCount = 0;
    const spiedDb: SyncSqlDatabase = {
      exec: (sql) => rawDb.exec(sql),
      prepare: (sql) => {
        prepareCount += 1;
        return rawDb.prepare(sql);
      },
    };

    try {
      const store = createSqliteIdempotencyStore(spiedDb, {
        expiredCleanupBatchSize: 10,
        expiredCleanupInterval: 3,
      });
      // Exactly 5 statements compiled eagerly at initialization
      expect(prepareCount).toBe(5);

      const now = 50_000;
      // Insert 2 already-expired records on writes #1 and #2 (interval=3 -> batch cleanup does NOT run yet!)
      for (let i = 1; i <= 2; i++) {
        store.find(`k_${String(i)}`, now);
        store.findInTx(spiedDb, `k_${String(i)}`, now);
        store.saveInTx(
          spiedDb,
          {
            compositeKey: `k_${String(i)}`,
            payloadHash: "h",
            receiptEncoded: "{}",
            batchEncoded: "{}",
            effectsDone: false,
            expiresAt: now - 10,
          },
          now - 100
        );
        store.markEffectsDone(`k_${String(i)}`);
      }
      // Zero additional db.prepare() calls across find / findInTx / saveInTx / markEffectsDone!
      expect(prepareCount).toBe(5);

      const beforeIntervalHit = rawDb
        .prepare("SELECT COUNT(*) as cnt FROM _onewrite_idempotency")
        .get() as { cnt: number | bigint };
      expect(Number(beforeIntervalHit.cnt)).toBe(2);

      // Write #3 hits saveCounter % 3 === 0 -> triggers batch cleanup of both expired rows!
      store.saveInTx(
        spiedDb,
        {
          compositeKey: "k_fresh",
          payloadHash: "h",
          receiptEncoded: "{}",
          batchEncoded: "{}",
          effectsDone: true,
          expiresAt: now + 10_000,
        },
        now
      );
      expect(prepareCount).toBe(5);
      const afterIntervalHit = rawDb
        .prepare("SELECT COUNT(*) as cnt FROM _onewrite_idempotency")
        .get() as { cnt: number | bigint };
      expect(Number(afterIntervalHit.cnt)).toBe(1);
    } finally {
      rawDb.close();
    }
  });

  it("passes the EXACT SAME full suite + file WAL check directly on native bun:sqlite Database under Bun runtime (#20)", async () => {
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    if (!isBun) {
      return;
    }
    const bunSqliteModuleName = "bun:sqlite";
    const { Database } = (await import(bunSqliteModuleName)) as {
      Database: new (filename: string) => SyncSqlDatabase & { close(): void };
    };

    // 1. Native in-memory bun:sqlite full suite (including .get() -> null, nested SAVEPOINT, BigInt repair, TTL subquery LIMIT cleanup)
    const memBunDb = new Database(":memory:");
    try {
      expect(
        memBunDb.prepare("SELECT 1 as x WHERE 1 = 0").get()
      ).toBeNull();
      await executeFullDriverAndIdempotencySuite(memBunDb);
    } finally {
      memBunDb.close();
    }

    // 2. Native file-backed bun:sqlite WAL verification
    const dir = mkdtempSync(join(tmpdir(), "ow-bun-wal-"));
    const fileBunDb = new Database(join(dir, "bun.db"));
    try {
      createSqliteDriver(fileBunDb, () => ({}));
      const modeRow = fileBunDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe("wal");
    } finally {
      fileBunDb.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
