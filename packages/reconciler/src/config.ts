import type {
  ConflictStrategy,
  ReconcilerCodedError,
  ReconcilerConfig,
  ResolvedReconcilerConfig,
} from "./types.ts";

export const DEFAULT_DEBOUNCE_MS = 800;
export const DEFAULT_MAX_CONFLICT_REBASES = 3;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 500;
export const DEFAULT_RETRY_MAX_MS = 8_000;
export const DEFAULT_WAIT_FOR_SEQ_TIMEOUT_MS = 5_000;
export const DEFAULT_CONFLICT_STRATEGY: ConflictStrategy = "keep-local-and-flag";
export const DEFAULT_FIELD_NAME = "value";

const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;

const NON_RETRYABLE_CODES: ReadonlySet<string> = new Set<string>([
  "VALIDATION_ERROR",
  "FORBIDDEN",
  "NOT_FOUND",
  "REVISION_CONFLICT",
  "READONLY_MODE",
  "MAINTENANCE_MODE",
  "DRAINING",
  "INVALID_CONFIG",
  "CASCADE_DEPTH_EXCEEDED",
]);

export function defaultIsRetryableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return true;
  }
  const candidate = error as ReconcilerCodedError;
  if (typeof candidate.code === "string" && NON_RETRYABLE_CODES.has(candidate.code)) {
    return false;
  }
  const status =
    typeof candidate.status === "number"
      ? candidate.status
      : typeof candidate.statusCode === "number"
        ? candidate.statusCode
        : undefined;
  if (
    status !== undefined &&
    status >= HTTP_CLIENT_ERROR_MIN &&
    status < HTTP_SERVER_ERROR_MIN &&
    status !== HTTP_REQUEST_TIMEOUT &&
    status !== HTTP_TOO_MANY_REQUESTS
  ) {
    return false;
  }
  return true;
}

function checkNum(name: string, val: number): number {
  if (!Number.isFinite(val) || val < 0) {
    throw new RangeError(`Invalid ReconcilerConfig.${name}: ${String(val)}`);
  }
  return val;
}

export function resolveReconcilerConfig(config?: ReconcilerConfig): ResolvedReconcilerConfig {
  const defaultDebounceMs = checkNum(
    "defaultDebounceMs",
    config?.defaultDebounceMs ?? DEFAULT_DEBOUNCE_MS
  );
  const defaultMaxWaitMs =
    config?.defaultMaxWaitMs !== undefined
      ? checkNum("defaultMaxWaitMs", config.defaultMaxWaitMs)
      : undefined;
  const defaultMaxConflictRebases = checkNum(
    "defaultMaxConflictRebases",
    config?.defaultMaxConflictRebases ?? DEFAULT_MAX_CONFLICT_REBASES
  );
  const defaultMaxRetries = checkNum(
    "defaultMaxRetries",
    config?.defaultMaxRetries ?? DEFAULT_MAX_RETRIES
  );
  const defaultRetryBaseMs = checkNum(
    "defaultRetryBaseMs",
    config?.defaultRetryBaseMs ?? DEFAULT_RETRY_BASE_MS
  );
  const defaultRetryMaxMs = checkNum(
    "defaultRetryMaxMs",
    config?.defaultRetryMaxMs ?? DEFAULT_RETRY_MAX_MS
  );

  if (defaultRetryMaxMs < defaultRetryBaseMs) {
    throw new RangeError("defaultRetryMaxMs must be >= defaultRetryBaseMs");
  }

  return {
    defaultDebounceMs,
    defaultMaxWaitMs,
    defaultMaxConflictRebases,
    defaultMaxRetries,
    defaultRetryBaseMs,
    defaultRetryMaxMs,
    defaultConflictStrategy: config?.defaultConflictStrategy ?? DEFAULT_CONFLICT_STRATEGY,
    isRetryableError: config?.isRetryableError ?? defaultIsRetryableError,
  };
}
