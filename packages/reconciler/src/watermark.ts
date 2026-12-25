import { DEFAULT_WAIT_FOR_SEQ_TIMEOUT_MS } from "./config.ts";
import { defaultReconcilerEnv } from "./env.ts";
import type {
  CachedWatermarkEntry,
  ChangeStreamPacket,
  ReadEnvelope,
  ReconcileReadOutcome,
  ReconcilerEnvironment,
  ResourceChangeWire,
} from "./types.ts";

export interface StreamInvalidationEvent {
  readonly type: "changes" | "resync";
  readonly epoch: string;
  readonly seq: number;
  readonly changes: readonly ResourceChangeWire[];
}

export interface WatermarkTrackerOptions {
  readonly env?: ReconcilerEnvironment;
  readonly onGapDetected?: (epoch: string, lastSeq: number) => void;
}

interface SeqWaiter {
  readonly targetSeq: number;
  readonly resolve: () => void;
  readonly timer: unknown;
}

export class WatermarkTracker {
  readonly #env: ReconcilerEnvironment;
  readonly #onGapDetected: ((epoch: string, lastSeq: number) => void) | undefined;
  #currentEpoch: string | null = null;
  #lastSeq = 0;
  readonly #invalidatedAtSeq: Map<string, number> = new Map();
  readonly #cachedEntries: Map<string, CachedWatermarkEntry<unknown>> = new Map();
  readonly #listeners: Set<(event: StreamInvalidationEvent) => void> = new Set();
  readonly #waiters: Set<SeqWaiter> = new Set();

  constructor(options?: WatermarkTrackerOptions) {
    this.#env = options?.env ?? defaultReconcilerEnv;
    this.#onGapDetected = options?.onGapDetected;
  }

  getCursor(): { readonly epoch: string | null; readonly seq: number } {
    return { epoch: this.#currentEpoch, seq: this.#lastSeq };
  }

  subscribeInvalidations(listener: (event: StreamInvalidationEvent) => void): () => void {
    this.#listeners.add(listener);
    return (): void => {
      this.#listeners.delete(listener);
    };
  }

  applyStreamPacket(packet: ChangeStreamPacket): void {
    if (this.#currentEpoch !== null && packet.epoch !== this.#currentEpoch) {
      this.#resetForNewEpoch(packet.epoch, packet.toSeq, packet.changes);
      return;
    }

    if (this.#currentEpoch === null) {
      this.#currentEpoch = packet.epoch;
    } else if (packet.fromSeq > this.#lastSeq + 1) {
      this.#onGapDetected?.(this.#currentEpoch, this.#lastSeq);
    }

    if (packet.toSeq < this.#lastSeq) {
      return;
    }

    this.#lastSeq = Math.max(this.#lastSeq, packet.toSeq);
    for (const change of packet.changes) {
      const prev = this.#invalidatedAtSeq.get(change.resource) ?? 0;
      if (packet.toSeq > prev) {
        this.#invalidatedAtSeq.set(change.resource, packet.toSeq);
      }
    }

    this.#emit({
      type: "changes",
      epoch: packet.epoch,
      seq: packet.toSeq,
      changes: packet.changes,
    });
    this.#wakeWaiters();
  }

  triggerFullResync(newEpoch: string, currentSeq: number): void {
    this.#resetForNewEpoch(newEpoch, currentSeq, []);
  }

  reconcileRead<TData>(
    queryKey: string,
    watchedResources: readonly string[],
    envelope: ReadEnvelope<TData>
  ): ReconcileReadOutcome<TData> {
    if (this.#currentEpoch !== null && envelope.epoch !== this.#currentEpoch) {
      this.#resetForNewEpoch(envelope.epoch, envelope.seq, []);
      this.#cachedEntries.set(queryKey, {
        epoch: envelope.epoch,
        seq: envelope.seq,
        data: envelope.data,
      });
      return {
        accepted: true,
        data: envelope.data,
        seq: envelope.seq,
        needsBackgroundRefetch: false,
        epochReset: true,
      };
    }

    if (this.#currentEpoch === null) {
      this.#currentEpoch = envelope.epoch;
    }
    if (envelope.seq > this.#lastSeq) {
      this.#lastSeq = envelope.seq;
      this.#wakeWaiters();
    }

    let latestInvalidated = 0;
    for (const resource of watchedResources) {
      const inv = this.#invalidatedAtSeq.get(resource) ?? 0;
      if (inv > latestInvalidated) {
        latestInvalidated = inv;
      }
    }
    const needsBackgroundRefetch = envelope.seq < latestInvalidated;
    const existing = this.#cachedEntries.get(queryKey);

    if (existing === undefined || envelope.seq >= existing.seq) {
      this.#cachedEntries.set(queryKey, {
        epoch: envelope.epoch,
        seq: envelope.seq,
        data: envelope.data,
      });
      return {
        accepted: true,
        data: envelope.data,
        seq: envelope.seq,
        needsBackgroundRefetch,
        epochReset: false,
      };
    }

    return {
      accepted: false,
      data: existing.data as TData,
      seq: existing.seq,
      needsBackgroundRefetch,
      epochReset: false,
    };
  }

  waitForSeq(targetSeq: number, timeoutMs: number = DEFAULT_WAIT_FOR_SEQ_TIMEOUT_MS): Promise<void> {
    if (this.#lastSeq >= targetSeq) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: SeqWaiter = {
        targetSeq,
        resolve,
        timer: this.#env.setTimeout(() => {
          this.#waiters.delete(waiter);
          reject(
            new Error(
              `Timed out waiting for seq ${String(targetSeq)} (current: ${String(this.#lastSeq)})`
            )
          );
        }, timeoutMs),
      };
      this.#waiters.add(waiter);
    });
  }

  #resetForNewEpoch(
    newEpoch: string,
    newSeq: number,
    changes: readonly ResourceChangeWire[]
  ): void {
    this.#currentEpoch = newEpoch;
    this.#lastSeq = newSeq;
    this.#invalidatedAtSeq.clear();
    this.#cachedEntries.clear();
    this.#emit({
      type: "resync",
      epoch: newEpoch,
      seq: newSeq,
      changes,
    });
    this.#wakeWaiters();
  }

  #emit(event: StreamInvalidationEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  #wakeWaiters(): void {
    for (const waiter of this.#waiters) {
      if (this.#lastSeq >= waiter.targetSeq) {
        this.#env.clearTimeout(waiter.timer);
        this.#waiters.delete(waiter);
        waiter.resolve();
      }
    }
  }
}

export function createWatermarkTracker(options?: WatermarkTrackerOptions): WatermarkTracker {
  return new WatermarkTracker(options);
}
