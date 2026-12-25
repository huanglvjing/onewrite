import {
  OneWriteError,
  type BaseActor,
  type FactJournal,
  type SavepointRunner,
  type SyncUnitOfWorkDriver,
} from "@onewrite/core";
import { resolveSqliteDriverConfig } from "./config.ts";
import type { SqliteDriverConfig, SyncSqlDatabase } from "./types.ts";

function isThenable(val: unknown): val is PromiseLike<unknown> {
  return (
    val !== null &&
    (typeof val === "object" || typeof val === "function") &&
    typeof (val as { then?: unknown }).then === "function"
  );
}

function extractJournalMode(row: unknown): string {
  if (typeof row === "string") {
    return row.toLowerCase();
  }
  if (typeof row === "object" && row !== null) {
    const values = Object.values(row as Record<string, unknown>);
    const first = values[0];
    if (typeof first === "string") {
      return first.toLowerCase();
    }
  }
  return "";
}

export function createSqliteDriver<
  TMutators,
  TActor extends BaseActor,
  TDb extends SyncSqlDatabase = SyncSqlDatabase,
>(
  db: NoInfer<TDb>,
  createMutators: (tx: TDb, journal: FactJournal, actor: TActor) => TMutators,
  config?: SqliteDriverConfig
): SyncUnitOfWorkDriver<TMutators, TDb, TActor> {
  const resolved = resolveSqliteDriverConfig(config);

  db.exec(`PRAGMA busy_timeout = ${String(resolved.busyTimeoutMs)}`);

  if (resolved.enforceWalMode) {
    const modeRow = db.prepare("PRAGMA journal_mode = WAL").get();
    const mode = extractJournalMode(modeRow);
    // 内存库 (:memory:) 在 SQLite 下返回 "memory"，物理文件库返回 "wal"
    if (mode !== "wal" && mode !== "memory") {
      throw new OneWriteError(
        "INVALID_CONFIG",
        `Failed to enable SQLite WAL journal_mode (got "${mode}"). Set enforceWalMode: false if intentional.`
      );
    }
  }

  let inTopTransaction = false;
  let savepointSeq = 0;

  const runSavepoint: SavepointRunner<TDb> = <S>(spFn: (nestedTx: TDb) => S): S => {
    savepointSeq += 1;
    const spName = `${resolved.savepointPrefix}${String(savepointSeq)}`;
    db.exec(`SAVEPOINT ${spName}`);
    try {
      const result = spFn(db);
      if (isThenable(result)) {
        throw new OneWriteError(
          "SYNC_TX_ASYNC_FORBIDDEN",
          "Asynchronous Promise return is forbidden inside SQLite SAVEPOINT."
        );
      }
      db.exec(`RELEASE SAVEPOINT ${spName}`);
      return result;
    } catch (err: unknown) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${spName}`);
        db.exec(`RELEASE SAVEPOINT ${spName}`);
      } catch {
        // Ignore secondary cleanup error if connection already aborted
      }
      throw err;
    }
  };

  return {
    createMutators,

    runTransaction<T>(fn: (tx: TDb, spRunner: SavepointRunner<TDb>) => T): T {
      if (inTopTransaction) {
        return runSavepoint((nestedTx) => fn(nestedTx, runSavepoint));
      }

      inTopTransaction = true;
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn(db, runSavepoint);
        if (isThenable(result)) {
          throw new OneWriteError(
            "SYNC_TX_ASYNC_FORBIDDEN",
            "Asynchronous Promise return is forbidden inside synchronous SQLite transaction."
          );
        }
        db.exec("COMMIT");
        return result;
      } catch (err: unknown) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // SQLite may have auto-rolled back on fatal error
        }
        throw err;
      } finally {
        inTopTransaction = false;
      }
    },
  };
}
