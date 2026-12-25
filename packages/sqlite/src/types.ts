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
}

export interface ResolvedSqliteIdempotencyConfig {
  readonly tableName: string;
  readonly expiredCleanupBatchSize: number;
}
