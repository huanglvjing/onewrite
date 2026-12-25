export interface ReconcilerEnvironment {
  readonly now: () => number;
  readonly setTimeout: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly randomUUID: () => string;
}

export type ConflictStrategy = "keep-local-and-flag" | "rebase-on-edit";

export interface ReconcilerConfig {
  readonly defaultDebounceMs?: number;
  readonly defaultMaxWaitMs?: number;
  readonly defaultMaxConflictRebases?: number;
  readonly defaultMaxRetries?: number;
  readonly defaultRetryBaseMs?: number;
  readonly defaultRetryMaxMs?: number;
  readonly defaultConflictStrategy?: ConflictStrategy;
  readonly isRetryableError?: (error: unknown) => boolean;
}

export interface ResolvedReconcilerConfig {
  readonly defaultDebounceMs: number;
  readonly defaultMaxWaitMs: number | undefined;
  readonly defaultMaxConflictRebases: number;
  readonly defaultMaxRetries: number;
  readonly defaultRetryBaseMs: number;
  readonly defaultRetryMaxMs: number;
  readonly defaultConflictStrategy: ConflictStrategy;
  readonly isRetryableError: (error: unknown) => boolean;
}

/** 与后端零耦合的结构化错误探测形状（基于属性结构识别，同时支持业务 code 与 HTTP status/statusCode） */
export interface ReconcilerCodedError {
  readonly code?: string;
  readonly status?: number;
  readonly statusCode?: number;
  readonly remoteVersion?: number;
  readonly remoteValue?: unknown;
}

export interface SaveFieldParams<TValue> {
  readonly value: TValue;
  readonly expectedVersion: number;
  readonly clientMutationId: string;
}

export interface SaveFieldResult<TValue> {
  readonly newVersion: number;
  readonly savedValue?: TValue;
}

export type SaveFieldFn<TValue> = (params: SaveFieldParams<TValue>) => Promise<SaveFieldResult<TValue>>;

export interface FieldRegistrationOptions<TValue> {
  readonly entityKey: string;
  readonly fieldName?: string;
  readonly serverValue: TValue;
  readonly serverVersion: number;
  readonly onSave: SaveFieldFn<TValue>;
  readonly isEqual?: (a: TValue, b: TValue) => boolean;
  readonly validate?: (value: TValue) => string | null;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly flushOnBlur?: boolean;
  readonly conflictStrategy?: ConflictStrategy;
  readonly isRetryableError?: (error: unknown) => boolean;
}

export interface InflightSave<TValue> {
  readonly sentValue: TValue;
  readonly sentBaseValue: TValue;
  readonly expectedVersion: number;
  readonly clientMutationId: string;
}

export interface PendingRemoteSnapshot<TValue> {
  readonly value: TValue;
  readonly version: number;
}

export interface FieldConflict<TValue> {
  readonly baseValue: TValue;
  readonly localValue: TValue;
  readonly remoteValue: TValue;
  readonly remoteVersion: number;
}

export interface FieldErrorInfo {
  readonly cause: unknown;
  readonly attempts: number;
}

export interface FieldMachineState<TValue> {
  readonly baseValue: TValue;
  readonly baseVersion: number;
  readonly localValue: TValue;
  readonly isDirty: boolean;
  readonly isFocused: boolean;
  readonly isComposing: boolean;
  readonly deferredCanonical: boolean;
  readonly isRetrying: boolean;
  readonly conflictRebaseCount: number;
  readonly validationError: string | null;
  readonly inflight: InflightSave<TValue> | null;
  readonly pendingRemote: PendingRemoteSnapshot<TValue> | null;
  readonly conflict: FieldConflict<TValue> | null;
  readonly error: FieldErrorInfo | null;
}

export interface ReconcilerSummary {
  readonly dirtyCount: number;
  readonly inflightCount: number;
  readonly errorCount: number;
  readonly conflictCount: number;
}

export interface PendingFieldEntry {
  readonly compositeKey: string;
  readonly entityKey: string;
  readonly fieldName: string;
  readonly isDirty: boolean;
  readonly isSaving: boolean;
  readonly hasError: boolean;
  readonly hasConflict: boolean;
}

export type ResourceChangeWire =
  | { readonly resource: string; readonly kind: "exact"; readonly keys: readonly string[] }
  | { readonly resource: string; readonly kind: "wildcard"; readonly scopes: readonly string[] };

export interface ChangeStreamPacket {
  readonly epoch: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly changes: readonly ResourceChangeWire[];
}

export interface ReadEnvelope<TData> {
  readonly epoch: string;
  readonly seq: number;
  readonly data: TData;
}

export interface CachedWatermarkEntry<TData> {
  readonly epoch: string;
  readonly seq: number;
  readonly data: TData;
}

export interface ReconcileReadOutcome<TData> {
  readonly accepted: boolean;
  readonly data: TData;
  readonly seq: number;
  readonly needsBackgroundRefetch: boolean;
  readonly epochReset: boolean;
}
