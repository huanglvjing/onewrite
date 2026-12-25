import type { ErrorCode } from "./types.ts";

const BRAND_SYMBOL: symbol = Symbol.for("@onewrite/error");

const CODE_LIST: readonly ErrorCode[] = [
  "INVALID_CONFIG",
  "CYCLE_DETECTED",
  "CASCADE_DEPTH_EXCEEDED",
  "INVALID_FACT_TRANSITION",
  "NESTED_PREPARE_FORBIDDEN",
  "READONLY_MODE",
  "MAINTENANCE_MODE",
  "DRAINING",
  "VALIDATION_ERROR",
  "FORBIDDEN",
  "NOT_FOUND",
  "PREPARE_TIMEOUT",
  "REVISION_CONFLICT",
  "IDEMPOTENCY_PAYLOAD_MISMATCH",
  "SYNC_TX_ASYNC_FORBIDDEN",
  "UNDECLARED_DERIVE_EMIT",
  "EXACT_LEDGER_OVERFLOW",
  "EFFECT_EXECUTION_FAILED",
];

const VALID_CODES: ReadonlySet<string> = new Set<string>(CODE_LIST);

const CODE_MAP: Readonly<{ [K in ErrorCode]: K }> = Object.freeze(
  Object.fromEntries(CODE_LIST.map((c) => [c, c])) as { [K in ErrorCode]: K }
);

export interface OneWriteErrorOptions {
  readonly cause?: unknown;
  readonly remoteVersion?: number;
  readonly remoteValue?: unknown;
  readonly committed?: boolean;
}

export class OneWriteError extends Error {
  readonly code: ErrorCode;
  readonly remoteVersion?: number;
  readonly remoteValue?: unknown;
  readonly committed?: boolean;

  static readonly Code: Readonly<{ [K in ErrorCode]: K }> = CODE_MAP;

  constructor(code: ErrorCode, message: string, options?: OneWriteErrorOptions) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "OneWriteError";
    this.code = code;
    Object.defineProperty(this, BRAND_SYMBOL, { value: true, enumerable: false });
    if (options?.remoteVersion !== undefined) {
      this.remoteVersion = options.remoteVersion;
    }
    if (options !== undefined && "remoteValue" in options) {
      this.remoteValue = options.remoteValue;
    }
    if (options?.committed !== undefined) {
      this.committed = options.committed;
    }
  }

  static is(err: unknown): err is OneWriteError {
    if (typeof err !== "object" || err === null) {
      return false;
    }
    if ((err as Record<symbol, unknown>)[BRAND_SYMBOL] === true) {
      return true;
    }
    const code = (err as { code?: unknown }).code;
    return err instanceof Error && typeof code === "string" && VALID_CODES.has(code);
  }

  static validationError(message: string): OneWriteError {
    return new OneWriteError("VALIDATION_ERROR", message);
  }

  static forbidden(message: string): OneWriteError {
    return new OneWriteError("FORBIDDEN", message);
  }

  static notFound(resource: string, key: string): OneWriteError {
    return new OneWriteError("NOT_FOUND", `Resource "${resource}" (${key}) not found.`);
  }

  static revisionConflict(
    resource: string,
    key: string,
    snapshot?: { readonly remoteVersion: number; readonly remoteValue?: unknown }
  ): OneWriteError {
    return new OneWriteError(
      "REVISION_CONFLICT",
      `Revision conflict on "${resource}" (${key}).`,
      snapshot === undefined
        ? undefined
        : "remoteValue" in snapshot
          ? { remoteVersion: snapshot.remoteVersion, remoteValue: snapshot.remoteValue }
          : { remoteVersion: snapshot.remoteVersion }
    );
  }
}

export function errConfig(msg: string): OneWriteError {
  return new OneWriteError("INVALID_CONFIG", msg);
}

export function errCycle(msg: string): OneWriteError {
  return new OneWriteError("CYCLE_DETECTED", msg);
}

export function errFact(msg: string): OneWriteError {
  return new OneWriteError("INVALID_FACT_TRANSITION", msg);
}

export function errSyncAsync(where: string): OneWriteError {
  return new OneWriteError("SYNC_TX_ASYNC_FORBIDDEN", `Async forbidden in sync tx (${where}).`);
}

export function isPromiseLike(val: unknown): val is PromiseLike<unknown> {
  return (
    val !== null &&
    (typeof val === "object" || typeof val === "function") &&
    typeof (val as { then?: unknown }).then === "function"
  );
}

export function assertSync<T>(val: T, where: string): Exclude<T, PromiseLike<any>> {
  if (isPromiseLike(val)) {
    throw errSyncAsync(where);
  }
  return val as Exclude<T, PromiseLike<any>>;
}
