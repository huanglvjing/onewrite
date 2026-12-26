import { OneWriteError } from "@onewrite/core";
import type {
  ResolvedSqliteDriverConfig,
  ResolvedSqliteIdempotencyConfig,
  SqliteDriverConfig,
  SqliteIdempotencyConfig,
} from "./types.ts";

export const SQL_IDENTIFIER_REGEX: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
export const DEFAULT_IDEMPOTENCY_TABLE = "_onewrite_idempotency";
export const DEFAULT_EXPIRED_CLEANUP_BATCH_SIZE = 32;
const DEFAULT_EXPIRED_CLEANUP_INTERVAL = 1;
export const DEFAULT_SAVEPOINT_PREFIX = "ow_sp_";
export const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
export const DEFAULT_ENFORCE_WAL_MODE = true;

export function assertValidSqlIdentifier(label: string, value: string): string {
  if (!SQL_IDENTIFIER_REGEX.test(value)) {
    throw new OneWriteError(
      "INVALID_CONFIG",
      `Invalid SQLite identifier for ${label}: "${value}".`
    );
  }
  return value;
}

export function resolveSqliteDriverConfig(
  config?: SqliteDriverConfig
): ResolvedSqliteDriverConfig {
  const savepointPrefix = assertValidSqlIdentifier(
    "savepointPrefix",
    config?.savepointPrefix ?? DEFAULT_SAVEPOINT_PREFIX
  );
  const busyTimeoutMs = config?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new OneWriteError(
      "INVALID_CONFIG",
      `SqliteDriverConfig.busyTimeoutMs must be an integer >= 0, got ${String(busyTimeoutMs)}.`
    );
  }
  return {
    savepointPrefix,
    busyTimeoutMs,
    enforceWalMode: config?.enforceWalMode ?? DEFAULT_ENFORCE_WAL_MODE,
  };
}

export function resolveSqliteIdempotencyConfig(
  config?: SqliteIdempotencyConfig
): ResolvedSqliteIdempotencyConfig {
  const tableName = assertValidSqlIdentifier(
    "tableName",
    config?.tableName ?? DEFAULT_IDEMPOTENCY_TABLE
  );
  const expiredCleanupBatchSize =
    config?.expiredCleanupBatchSize ?? DEFAULT_EXPIRED_CLEANUP_BATCH_SIZE;
  if (!Number.isInteger(expiredCleanupBatchSize) || expiredCleanupBatchSize < 0) {
    throw new OneWriteError(
      "INVALID_CONFIG",
      `SqliteIdempotencyConfig.expiredCleanupBatchSize must be an integer >= 0, got ${String(expiredCleanupBatchSize)}.`
    );
  }
  const expiredCleanupInterval =
    config?.expiredCleanupInterval ?? DEFAULT_EXPIRED_CLEANUP_INTERVAL;
  if (!Number.isInteger(expiredCleanupInterval) || expiredCleanupInterval < 1) {
    throw new OneWriteError(
      "INVALID_CONFIG",
      `SqliteIdempotencyConfig.expiredCleanupInterval must be an integer >= 1, got ${String(expiredCleanupInterval)}.`
    );
  }
  return {
    tableName,
    expiredCleanupBatchSize,
    expiredCleanupInterval,
  };
}
