import type { StoredIdempotencyRecord, SyncIdempotencyStore } from "@onewrite/core";
import { resolveSqliteIdempotencyConfig } from "./config.ts";
import type { SqliteIdempotencyConfig, SyncSqlDatabase, SyncSqlStatement } from "./types.ts";

interface CompiledIdempotencyStatements {
  readonly select: SyncSqlStatement;
  readonly cleanupBatch: SyncSqlStatement;
  readonly deleteExpiredKey: SyncSqlStatement;
  readonly insert: SyncSqlStatement;
  readonly markDone: SyncSqlStatement;
}

interface RawIdempotencyRow {
  readonly composite_key: string;
  readonly payload_hash: string;
  readonly receipt_encoded: string;
  readonly batch_encoded: string;
  readonly effects_done: number | bigint;
  readonly expires_at: number | bigint;
}

function mapRow(row: unknown): StoredIdempotencyRecord | undefined {
  // 统一使用 row == null 消除 bun:sqlite (.get() 未命中返回 null) 与 node:sqlite/better-sqlite3 (返回 undefined) 的运行时分叉
  if (row == null) {
    return undefined;
  }
  const r = row as RawIdempotencyRow;
  return {
    compositeKey: r.composite_key,
    payloadHash: r.payload_hash,
    receiptEncoded: r.receipt_encoded,
    batchEncoded: r.batch_encoded,
    effectsDone: Number(r.effects_done) === 1,
    expiresAt: Number(r.expires_at),
  };
}

export function createSqliteIdempotencyStore<TDb extends SyncSqlDatabase = SyncSqlDatabase>(
  db: TDb,
  config?: SqliteIdempotencyConfig
): SyncIdempotencyStore<TDb> {
  const resolved = resolveSqliteIdempotencyConfig(config);
  const tbl = resolved.tableName;

  db.exec(
    `CREATE TABLE IF NOT EXISTS ${tbl} (
      composite_key TEXT PRIMARY KEY,
      payload_hash TEXT NOT NULL,
      receipt_encoded TEXT NOT NULL,
      batch_encoded TEXT NOT NULL,
      effects_done INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_${tbl}_expires_at ON ${tbl}(expires_at);`
  );

  const selectSql = `SELECT composite_key, payload_hash, receipt_encoded, batch_encoded, effects_done, expires_at FROM ${tbl} WHERE composite_key = ? AND expires_at > ?`;
  const cleanupBatchSql = `DELETE FROM ${tbl} WHERE rowid IN (SELECT rowid FROM ${tbl} WHERE expires_at <= ? LIMIT ?)`;
  const deleteExpiredKeySql = `DELETE FROM ${tbl} WHERE composite_key = ? AND expires_at <= ?`;
  const insertSql = `INSERT OR IGNORE INTO ${tbl} (composite_key, payload_hash, receipt_encoded, batch_encoded, effects_done, expires_at) VALUES (?, ?, ?, ?, ?, ?)`;
  const markDoneSql = `UPDATE ${tbl} SET effects_done = 1 WHERE composite_key = ?`;

  // 按数据库连接句柄预编译并缓存全部 5 条 Statement，彻底消除写锁热路径上的重复 SQL 解析编译开销
  const stmtCache = new WeakMap<SyncSqlDatabase, CompiledIdempotencyStatements>();
  const getStmts = (target: SyncSqlDatabase): CompiledIdempotencyStatements => {
    let compiled = stmtCache.get(target);
    if (!compiled) {
      compiled = {
        select: target.prepare(selectSql),
        cleanupBatch: target.prepare(cleanupBatchSql),
        deleteExpiredKey: target.prepare(deleteExpiredKeySql),
        insert: target.prepare(insertSql),
        markDone: target.prepare(markDoneSql),
      };
      stmtCache.set(target, compiled);
    }
    return compiled;
  };
  getStmts(db);

  let saveCounter = 0;

  const queryOn = (
    target: SyncSqlDatabase,
    compositeKey: string,
    nowMs: number
  ): StoredIdempotencyRecord | undefined => {
    const row = getStmts(target).select.get(compositeKey, nowMs);
    return mapRow(row);
  };

  return {
    find(compositeKey: string, nowMs: number): StoredIdempotencyRecord | undefined {
      return queryOn(db, compositeKey, nowMs);
    },

    findInTx(tx: TDb, compositeKey: string, nowMs: number): StoredIdempotencyRecord | undefined {
      return queryOn(tx, compositeKey, nowMs);
    },

    saveInTx(
      tx: TDb,
      record: StoredIdempotencyRecord,
      nowMs: number
    ): { readonly inserted: boolean } {
      const stmts = getStmts(tx);
      saveCounter += 1;
      if (
        resolved.expiredCleanupBatchSize > 0 &&
        saveCounter % resolved.expiredCleanupInterval === 0
      ) {
        stmts.cleanupBatch.run(nowMs, resolved.expiredCleanupBatchSize);
      }
      stmts.deleteExpiredKey.run(record.compositeKey, nowMs);

      const res = stmts.insert.run(
        record.compositeKey,
        record.payloadHash,
        record.receiptEncoded,
        record.batchEncoded,
        record.effectsDone ? 1 : 0,
        record.expiresAt
      );
      return {
        inserted: Number(res.changes) > 0,
      };
    },

    markEffectsDone(compositeKey: string): void {
      getStmts(db).markDone.run(compositeKey);
    },
  };
}
