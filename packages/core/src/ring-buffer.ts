export interface SequencedRingItem {
  readonly fromSeq: number;
  readonly toSeq: number;
}

export type RingCatchupLookup<TItem> =
  | { readonly ok: true; readonly items: readonly TItem[] }
  | { readonly ok: false };

export class CommitRingBuffer<TItem extends SequencedRingItem> {
  readonly #slots: Array<TItem | undefined>;
  readonly #mask: number;
  #writeCount = 0;

  constructor(capacity: number) {
    this.#slots = new Array<TItem | undefined>(capacity);
    this.#mask = capacity - 1;
  }

  push(item: TItem): void {
    this.#slots[this.#writeCount & this.#mask] = item;
    this.#writeCount += 1;
  }

  readSince(afterSeq: number, currentSeq: number): RingCatchupLookup<TItem> {
    if (afterSeq < 0 || afterSeq > currentSeq) {
      return { ok: false };
    }
    if (afterSeq === currentSeq) {
      return { ok: true, items: [] };
    }

    const retainedCount = Math.min(this.#writeCount, this.#slots.length);
    if (retainedCount === 0) {
      return { ok: false };
    }

    const startIdx = this.#writeCount - retainedCount;
    const collected: TItem[] = [];
    for (let i = startIdx; i < this.#writeCount; i++) {
      const item = this.#slots[i & this.#mask];
      if (item !== undefined && item.toSeq > afterSeq) {
        collected.push(item);
      }
    }

    const first = collected[0];
    if (first === undefined || first.fromSeq > afterSeq + 1) {
      return { ok: false };
    }

    return { ok: true, items: collected };
  }
}
