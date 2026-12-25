import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

/**
 * 模拟 bun:sqlite 的两处运行时分叉行为 (#20)：
 * 1. .get() 未命中时返回 null 而非 undefined；
 * 2. 同时严苛断言任何传入参数绝不能包含 undefined（兼容 node:sqlite/better-sqlite3 的参数校验）。
 */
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

describe("@onewrite/sqlite driver & persistent idempotency store on real node:sqlite (#14, #15, #20)", () => {
  it("enforces WAL mode on file DB, exempts :memory:, and validates SQL identifiers", () => {
    const dir = mkdtempSync(join(tmpdir(), "ow-sqlite-"));
    const dbPath = join(dir, "test.db");
    const fileDb = new DatabaseSync(dbPath);
    try {
      const driver = createSqliteDriver(fileDb, () => ({}));
      expect(typeof driver.runTransaction).toBe("function");
      const modeRow = fileDb.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      expect(modeRow.journal_mode.toLowerCase()).toBe("wal");

      // Invalid SQL identifier rejected at startup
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

      // Simulated DB refusing WAL mode fails closed when enforceWalMode: true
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

  it("supports BEGIN IMMEDIATE, nested SAVEPOINT partial rollback, BigInt idempotency repair, unique conflict replay, and batch TTL subquery cleanup under bun:sqlite simulation (#14, #15, #20)", async () => {
    const rawDb = new DatabaseSync(":memory:");
    rawDb.exec(`
      CREATE TABLE items (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        title TEXT NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );
    `);

    const db = wrapAsBunSqliteSimulator(rawDb);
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

    // Verify DB has ONLY i1, NOT i_bad!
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

    // 3. Direct saveInTx unique conflict returns { inserted: false } (#14) and batch TTL subquery cleans expired rows (#20)
    const now = 1_000_000;
    driver.runTransaction((tx) => {
      // Nested re-entrant runTransaction delegates to SAVEPOINT cleanly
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

      // Seed 3 already-expired rows and verify batch cleanup with LIMIT 2 deletes 2 per saveInTx without syntax error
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
      .get() as { cnt: number };
    expect(Number(remainingExpired.cnt)).toBe(1);

    // Forbid async Promise inside driver.runTransaction & savepoint
    expect(() =>
      driver.runTransaction((() => Promise.resolve("bad")) as any)
    ).toThrowError(expect.objectContaining({ code: "SYNC_TX_ASYNC_FORBIDDEN" }));

    expect(() =>
      driver.runTransaction((_tx, sp) => sp((() => Promise.resolve("bad")) as any))
    ).toThrowError(expect.objectContaining({ code: "SYNC_TX_ASYNC_FORBIDDEN" }));

    rawDb.close();
  });

  it("runs directly against native bun:sqlite Database when executed under Bun runtime (#20)", async () => {
    const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
    if (!isBun) {
      return;
    }
    const bunSqliteModuleName = "bun:sqlite";
    const { Database } = (await import(bunSqliteModuleName)) as {
      Database: new (filename: string) => SyncSqlDatabase & { close(): void };
    };
    const bunDb = new Database(":memory:");
    try {
      bunDb.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)");
      // Confirm native bun:sqlite returns null on .get() miss
      expect(bunDb.prepare("SELECT body FROM notes WHERE id = ?").get("missing")).toBeNull();

      const NoteRes = defineResource("note", { serializeKey: (id: string) => id });
      const idem = createSqliteIdempotencyStore(bunDb);
      const drv = createSqliteDriver(
        bunDb,
        (tx: SyncSqlDatabase, journal: FactJournal, _actor: TestActor) => ({
          addNote: trackMutator(journal, {
            run: (p: { id: string; body: string }) => {
              tx.prepare("INSERT INTO notes (id, body) VALUES (?, ?)").run(p.id, p.body);
              return p.id;
            },
            record: ([p]) => ({ kind: "touch", resource: NoteRes, key: p.id, op: "create" }),
          }),
        })
      );

      type BunEnv = OneWriteEnv<
        { addNote: (p: { id: string; body: string }) => string },
        SyncSqlDatabase,
        TestActor
      >;
      const addAction = defineAction<BunEnv>()({
        access: "authenticated",
        input: z.object({ id: z.string(), body: z.string() }),
        run: (ctx, input) => ctx.mutators.addNote(input),
      });

      const ow = createOneWrite({
        driver: drv,
        idempotencyStore: idem,
        actions: { "note.add": addAction },
      });

      const actor: TestActor = { id: "u1", role: "admin", scopeId: "t_bun" };
      const r1 = await ow.actions["note.add"](
        { id: "n1", body: "Hello Bun" },
        { actor, operationKey: "bun-op-1" }
      );
      const r2 = await ow.actions["note.add"](
        { id: "n1", body: "Hello Bun" },
        { actor, operationKey: "bun-op-1" }
      );
      expect(r1.idempotentReplay).toBe(false);
      expect(r2.idempotentReplay).toBe(true);
      expect(bunDb.prepare("SELECT body FROM notes WHERE id = ?").get("n1")).toEqual({
        body: "Hello Bun",
      });
    } finally {
      bunDb.close();
    }
  });
});
