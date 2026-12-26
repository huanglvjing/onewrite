export interface SyncSqlRunResult {
  readonly changes: number | bigint;
  readonly lastInsertRowid?: number | bigint;
}

export interface SyncSqlStatement {
  run(...params: unknown[]): SyncSqlRunResult;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface SyncSqlDatabase {
  exec(sql: string): void;
  prepare(sql: string): SyncSqlStatement;
}

export interface SqliteDriverConfig {
  readonly savepointPrefix?: string;
  readonly busyTimeoutMs?: number;
  readonly enforceWalMode?: boolean;
}

export interface ResolvedSqliteDriverConfig {
  readonly savepointPrefix: string;
  readonly busyTimeoutMs: number;
  readonly enforceWalMode: boolean;
}

export interface SqliteIdempotencyConfig {
  readonly tableName?: string;
  readonly expiredCleanupBatchSize?: number;
  /** 每隔多少次幂等落盘触发一次过期行批量清理（默认为 1；高频写入场景可设为 32 等正整数摊销范围清理开销） */
  readonly expiredCleanupInterval?: number;
}

export interface ResolvedSqliteIdempotencyConfig {
  readonly tableName: string;
  readonly expiredCleanupBatchSize: number;
  readonly expiredCleanupInterval: number;
}
