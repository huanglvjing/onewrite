import type { RuntimeEnvironment } from "./types.ts";

export class BatchCoalescer<TBatch> {
  readonly #windowMs: number;
  readonly #env: RuntimeEnvironment;
  readonly #mergeFn: (accumulated: TBatch, incoming: TBatch) => TBatch;
  readonly #deliverFn: (batch: TBatch) => Promise<void>;

  #cooldownTimer: unknown = null;
  #pendingBatch: TBatch | null = null;
  readonly #inflightDeliveries: Set<Promise<void>> = new Set();

  constructor(
    windowMs: number,
    env: RuntimeEnvironment,
    merge: (accumulated: TBatch, incoming: TBatch) => TBatch,
    deliver: (batch: TBatch) => Promise<void>
  ) {
    this.#windowMs = windowMs;
    this.#env = env;
    this.#mergeFn = merge;
    this.#deliverFn = deliver;
  }

  push(batch: TBatch): void {
    if (this.#cooldownTimer === null) {
      this.#startCooldown();
      this.#scheduleMicrotaskDelivery(batch);
      return;
    }
    this.#pendingBatch =
      this.#pendingBatch === null ? batch : this.#mergeFn(this.#pendingBatch, batch);
  }

  async flushAll(): Promise<void> {
    if (this.#cooldownTimer !== null) {
      this.#env.clearTimeout(this.#cooldownTimer);
      this.#cooldownTimer = null;
    }
    if (this.#pendingBatch !== null) {
      const tail = this.#pendingBatch;
      this.#pendingBatch = null;
      this.#dispatchNow(tail);
    }
    while (this.#inflightDeliveries.size > 0) {
      await Promise.all([...this.#inflightDeliveries]);
    }
  }

  #startCooldown(): void {
    this.#cooldownTimer = this.#env.setTimeout(() => {
      if (this.#pendingBatch !== null) {
        const nextBatch = this.#pendingBatch;
        this.#pendingBatch = null;
        this.#dispatchNow(nextBatch);
        this.#startCooldown();
      } else {
        this.#cooldownTimer = null;
      }
    }, this.#windowMs);
  }

  #scheduleMicrotaskDelivery(batch: TBatch): void {
    let resolveGate!: () => void;
    const gate = new Promise<void>((res) => {
      resolveGate = res;
    });
    this.#inflightDeliveries.add(gate);
    this.#env.queueMicrotask(() => {
      void this.#deliverFn(batch).finally(() => {
        this.#inflightDeliveries.delete(gate);
        resolveGate();
      });
    });
  }

  #dispatchNow(batch: TBatch): void {
    const p = this.#deliverFn(batch).finally(() => {
      this.#inflightDeliveries.delete(p);
    });
    this.#inflightDeliveries.add(p);
  }
}
