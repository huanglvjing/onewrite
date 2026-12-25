import { errConfig } from "./errors.ts";
import type { CoreLimitsConfig, ResolvedCoreLimitsConfig } from "./types.ts";

export const DEFAULT_MAX_EXACT_FACTS_PER_TX = 10_000;
export const DEFAULT_COALESCE_THRESHOLD = 64;
export const DEFAULT_MAX_CASCADE_DEPTH = 4;
export const MAX_ALLOWED_CASCADE_DEPTH = 16;
export const DEFAULT_RING_BUFFER_CAPACITY = 512;
export const MIN_RING_BUFFER_CAPACITY = 16;
export const DEFAULT_COALESCE_WINDOW_MS = 16;
export const DEFAULT_SLOW_ATOMIC_PHASE_WARN_MS = 50;
export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
export const DEFAULT_PREPARE_TIMEOUT_MS = 30_000;
export const DEFAULT_IDEMPOTENCY_TTL_MS = 86_400_000;
export const DEFAULT_EFFECT_MAX_RETRIES = 2;
export const DEFAULT_EFFECT_RETRY_BASE_MS = 50;
export const DEFAULT_SCOPE_ID = "_default_";

function posInt(name: string, val: number): number {
  if (!Number.isInteger(val) || val < 1) {
    throw errConfig(`limits.${name} must be integer >= 1, got ${String(val)}`);
  }
  return val;
}

function posNum(name: string, val: number): number {
  if (val <= 0 || Number.isNaN(val)) {
    throw errConfig(`limits.${name} must be > 0, got ${String(val)}`);
  }
  return val;
}

export function resolveCoreLimits(input?: CoreLimitsConfig): ResolvedCoreLimitsConfig {
  const maxCascadeDepth = posInt("maxCascadeDepth", input?.maxCascadeDepth ?? DEFAULT_MAX_CASCADE_DEPTH);
  if (maxCascadeDepth > MAX_ALLOWED_CASCADE_DEPTH) {
    throw errConfig(`limits.maxCascadeDepth > ${String(MAX_ALLOWED_CASCADE_DEPTH)}`);
  }

  const ringBufferCapacity = posInt(
    "ringBufferCapacity",
    input?.ringBufferCapacity ?? DEFAULT_RING_BUFFER_CAPACITY
  );
  if (
    ringBufferCapacity < MIN_RING_BUFFER_CAPACITY ||
    (ringBufferCapacity & (ringBufferCapacity - 1)) !== 0
  ) {
    throw errConfig(
      `limits.ringBufferCapacity must be power of 2 >= ${String(MIN_RING_BUFFER_CAPACITY)}`
    );
  }

  const defaultEffectMaxRetries = input?.defaultEffectMaxRetries ?? DEFAULT_EFFECT_MAX_RETRIES;
  if (!Number.isInteger(defaultEffectMaxRetries) || defaultEffectMaxRetries < 0) {
    throw errConfig("limits.defaultEffectMaxRetries must be integer >= 0");
  }

  return {
    maxExactFactsPerTx: posInt(
      "maxExactFactsPerTx",
      input?.maxExactFactsPerTx ?? DEFAULT_MAX_EXACT_FACTS_PER_TX
    ),
    defaultCoalesceThreshold: posInt(
      "defaultCoalesceThreshold",
      input?.defaultCoalesceThreshold ?? DEFAULT_COALESCE_THRESHOLD
    ),
    maxCascadeDepth,
    ringBufferCapacity,
    defaultCoalesceWindowMs: posInt(
      "defaultCoalesceWindowMs",
      input?.defaultCoalesceWindowMs ?? DEFAULT_COALESCE_WINDOW_MS
    ),
    slowAtomicPhaseWarnMs: posNum(
      "slowAtomicPhaseWarnMs",
      input?.slowAtomicPhaseWarnMs ?? DEFAULT_SLOW_ATOMIC_PHASE_WARN_MS
    ),
    defaultDrainTimeoutMs: posNum(
      "defaultDrainTimeoutMs",
      input?.defaultDrainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS
    ),
    defaultPrepareTimeoutMs: posNum(
      "defaultPrepareTimeoutMs",
      input?.defaultPrepareTimeoutMs ?? DEFAULT_PREPARE_TIMEOUT_MS
    ),
    defaultIdempotencyTtlMs: posNum(
      "defaultIdempotencyTtlMs",
      input?.defaultIdempotencyTtlMs ?? DEFAULT_IDEMPOTENCY_TTL_MS
    ),
    defaultEffectMaxRetries,
    defaultEffectRetryBaseMs: posInt(
      "defaultEffectRetryBaseMs",
      input?.defaultEffectRetryBaseMs ?? DEFAULT_EFFECT_RETRY_BASE_MS
    ),
  };
}
