import { OneWriteError } from "./errors.ts";

interface InflightEntry {
  readonly payloadHash: string;
  readonly promise: Promise<unknown>;
}

export class CompositeSingleflight {
  readonly #entries: Map<string, InflightEntry> = new Map();

  run<T>(
    compositeKey: string,
    operationKey: string,
    payloadHash: string,
    execute: () => Promise<T>
  ): Promise<T> {
    const existing = this.#entries.get(compositeKey);
    if (existing !== undefined) {
      if (existing.payloadHash !== payloadHash) {
        throw new OneWriteError(
          "IDEMPOTENCY_PAYLOAD_MISMATCH",
          `Operation key "${operationKey}" payload mismatch.`
        );
      }
      return existing.promise as Promise<T>;
    }

    const promise = (async (): Promise<T> => {
      try {
        return await execute();
      } finally {
        this.#entries.delete(compositeKey);
      }
    })();

    this.#entries.set(compositeKey, { payloadHash, promise });
    return promise;
  }
}
