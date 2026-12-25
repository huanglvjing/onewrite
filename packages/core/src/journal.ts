import { decodeStructured, encodeStructured } from "./codec.ts";
import { errFact, OneWriteError } from "./errors.ts";
import type { CompiledResourceGraph } from "./resource.ts";
import type {
  ChangeStreamPacket,
  CommittedChangeBatch,
  EntityOp,
  ExactFactEntry,
  ExactFactView,
  FactJournal,
  FactRecord,
  ResourceChangeWire,
  ResourceDescriptor,
} from "./types.ts";

interface MutableFactEntry {
  readonly resource: ResourceDescriptor<string, any, any>;
  readonly serializedKey: string;
  initialKey: unknown;
  key: unknown;
  op: EntityOp;
  moved: boolean;
  aspects: Set<string>;
  entityVersion: number | undefined;
  detail: unknown;
}

interface JournalFrame {
  readonly entriesByRes: Map<string, Map<string, MutableFactEntry>>;
  readonly bulkSummaryRes: Set<string>;
  readonly entityVersions: Map<string, number>;
  readonly rollbacks: Array<() => void | Promise<void>>;
  uniqueCount: number;
}

export interface DirtyRoundSignal {
  readonly aspects: ReadonlySet<string>;
  readonly ops: ReadonlySet<EntityOp>;
}

function cloneFrame(src: JournalFrame): JournalFrame {
  const entriesByRes: Map<string, Map<string, MutableFactEntry>> = new Map();
  for (const [resName, inner] of src.entriesByRes) {
    const innerCopy: Map<string, MutableFactEntry> = new Map();
    for (const [k, entry] of inner) {
      innerCopy.set(k, {
        ...entry,
        aspects: new Set(entry.aspects),
      });
    }
    entriesByRes.set(resName, innerCopy);
  }
  return {
    entriesByRes,
    bulkSummaryRes: new Set(src.bulkSummaryRes),
    entityVersions: new Map(src.entityVersions),
    rollbacks: [],
    uniqueCount: src.uniqueCount,
  };
}

function hasParentMoved(
  res: ResourceDescriptor<string, any, any>,
  kA: unknown,
  kB: unknown
): boolean {
  const belongsTo = res.config.belongsTo;
  if (!belongsTo) {
    return false;
  }
  for (const edge of Object.values(belongsTo)) {
    const s = edge.resource.config.serializeKey;
    if (s(edge.mapKey(kA)) !== s(edge.mapKey(kB))) {
      return true;
    }
  }
  return false;
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return (
    val !== null &&
    typeof val === "object" &&
    !Array.isArray(val) &&
    !(val instanceof Date) &&
    !(val instanceof Uint8Array)
  );
}

export class TransactionJournal implements FactJournal, ExactFactView {
  readonly #stack: JournalFrame[];
  readonly #maxFacts: number;
  readonly #canSummarize: boolean;
  readonly #onSeen: (res: ResourceDescriptor<string, any, any>) => void;
  #delta: Map<string, { aspects: Set<string>; ops: Set<EntityOp> }> = new Map();

  constructor(
    maxFacts: number,
    canSummarize: boolean,
    onSeen: (res: ResourceDescriptor<string, any, any>) => void
  ) {
    this.#maxFacts = maxFacts;
    this.#canSummarize = canSummarize;
    this.#onSeen = onSeen;
    this.#stack = [
      {
        entriesByRes: new Map(),
        bulkSummaryRes: new Set(),
        entityVersions: new Map(),
        rollbacks: [],
        uniqueCount: 0,
      },
    ];
  }

  #top(): JournalFrame {
    return this.#stack[this.#stack.length - 1]!;
  }

  pushSp(): void {
    this.#stack.push(cloneFrame(this.#top()));
  }

  commitSp(): void {
    if (this.#stack.length <= 1) {
      return;
    }
    const child = this.#stack.pop()!;
    const parent = this.#top();
    const inheritedRollbacks = [...parent.rollbacks, ...child.rollbacks];

    parent.entriesByRes.clear();
    for (const [k, v] of child.entriesByRes) parent.entriesByRes.set(k, v);
    parent.bulkSummaryRes.clear();
    for (const r of child.bulkSummaryRes) parent.bulkSummaryRes.add(r);
    parent.entityVersions.clear();
    for (const [k, v] of child.entityVersions) parent.entityVersions.set(k, v);
    parent.rollbacks.length = 0;
    parent.rollbacks.push(...inheritedRollbacks);
    parent.uniqueCount = child.uniqueCount;
  }

  rollbackSp(): readonly (() => void | Promise<void>)[] {
    if (this.#stack.length <= 1) {
      return [];
    }
    return [...this.#stack.pop()!.rollbacks].reverse();
  }

  popRollbacks(): readonly (() => void | Promise<void>)[] {
    const all: Array<() => void | Promise<void>> = [];
    for (const frame of this.#stack) {
      all.push(...frame.rollbacks);
    }
    this.#stack.length = 1;
    this.#top().rollbacks.length = 0;
    return all.reverse();
  }

  addRb(fn: () => void | Promise<void>): void {
    this.#top().rollbacks.push(fn);
  }

  isEmpty(): boolean {
    const f = this.#top();
    return f.uniqueCount === 0 && f.bulkSummaryRes.size === 0;
  }

  record(fact: FactRecord | readonly FactRecord[] | null | undefined): void {
    if (fact == null) {
      return;
    }
    if (Array.isArray(fact)) {
      for (const item of fact) this.#applyOne(item);
      return;
    }
    this.#applyOne(fact as FactRecord);
  }

  setVer<TKey>(
    res: ResourceDescriptor<string, TKey, any>,
    key: TKey,
    newVersion: number
  ): void {
    this.#onSeen(res);
    const sKey = res.config.serializeKey(key);
    const frame = this.#top();
    frame.entityVersions.set(`${res.name}:${sKey}`, newVersion);
    const existing = frame.entriesByRes.get(res.name)?.get(sKey);
    if (existing) {
      existing.entityVersion = newVersion;
    }
  }

  popDelta(): ReadonlyMap<string, DirtyRoundSignal> {
    const current = this.#delta;
    this.#delta = new Map();
    return current;
  }

  entriesOf<TKey, TDetail = unknown>(
    res: ResourceDescriptor<string, TKey, any>
  ): readonly ExactFactEntry<TKey, TDetail>[] {
    const map = this.#top().entriesByRes.get(res.name);
    if (!map) {
      return [];
    }
    const out: ExactFactEntry<TKey, TDetail>[] = [];
    for (const item of map.values()) {
      out.push({
        serializedKey: item.serializedKey,
        initialKey: item.initialKey as TKey,
        key: item.key as TKey,
        op: item.op,
        moved: item.moved,
        aspects: item.aspects,
        entityVersion: item.entityVersion,
        detail: item.detail as TDetail | undefined,
      });
    }
    return out;
  }

  affectedKeysOf<TKey>(res: ResourceDescriptor<string, TKey, any>): readonly TKey[] {
    const map = this.#top().entriesByRes.get(res.name);
    if (!map) {
      return [];
    }
    const out: TKey[] = [];
    for (const item of map.values()) {
      out.push(item.key as TKey);
    }
    return out;
  }

  isBulkSummary(res: ResourceDescriptor<string, any, any>): boolean {
    return this.#top().bulkSummaryRes.has(res.name);
  }

  get entityVersions(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#top().entityVersions);
  }

  #applyOne(fact: FactRecord): void {
    const res = fact.resource;
    this.#onSeen(res);
    const frame = this.#top();

    let sKey: string;
    let incomingOp: EntityOp | "move";
    let kFrom: unknown;
    let kTo: unknown;

    if (fact.kind === "move") {
      const sFrom = res.config.serializeKey(fact.from);
      const sTo = res.config.serializeKey(fact.to);
      if (sFrom !== sTo) {
        throw errFact(`Move on "${res.name}" changed PK ("${sFrom}" != "${sTo}").`);
      }
      sKey = sTo;
      incomingOp = "move";
      kFrom = fact.from;
      kTo = fact.to;
    } else {
      sKey = res.config.serializeKey(fact.key);
      incomingOp = fact.op;
      kFrom = fact.key;
      kTo = fact.key;
    }

    const effectiveOp: EntityOp = incomingOp === "move" ? "update" : incomingOp;
    if (frame.bulkSummaryRes.has(res.name)) {
      this.#markDelta(res.name, fact.aspects, effectiveOp);
      return;
    }

    let resMap = frame.entriesByRes.get(res.name);
    if (!resMap) {
      resMap = new Map();
      frame.entriesByRes.set(res.name, resMap);
    }

    const existing = resMap.get(sKey);
    const versionKey = `${res.name}:${sKey}`;

    if (existing === undefined) {
      if (frame.uniqueCount >= this.#maxFacts) {
        if (!this.#canSummarize) {
          throw new OneWriteError(
            "EXACT_LEDGER_OVERFLOW",
            `Exceeded maxExactFactsPerTx (${String(this.#maxFacts)}).`
          );
        }
        frame.uniqueCount -= resMap.size;
        resMap.clear();
        frame.bulkSummaryRes.add(res.name);
        this.#markDelta(res.name, fact.aspects, effectiveOp);
        return;
      }

      resMap.set(sKey, {
        resource: res,
        serializedKey: sKey,
        initialKey: kFrom,
        key: kTo,
        op: effectiveOp,
        moved: incomingOp === "move" ? hasParentMoved(res, kFrom, kTo) : false,
        aspects: new Set(fact.aspects ?? []),
        entityVersion: fact.entityVersion,
        detail: fact.detail,
      });
      frame.uniqueCount += 1;
      if (fact.entityVersion !== undefined) {
        frame.entityVersions.set(versionKey, fact.entityVersion);
      }
      this.#markDelta(res.name, fact.aspects, effectiveOp);
      return;
    }

    switch (existing.op) {
      case "create": {
        if (incomingOp === "create") {
          throw errFact(`Illegal create -> create on "${res.name}" (${sKey}).`);
        }
        if (incomingOp === "delete") {
          resMap.delete(sKey);
          frame.uniqueCount -= 1;
          frame.entityVersions.delete(versionKey);
          return;
        }
        existing.initialKey = kTo;
        existing.key = kTo;
        existing.moved = false;
        this.#mergeMetadata(existing, fact, frame, versionKey);
        this.#markDelta(res.name, fact.aspects, "create");
        return;
      }

      case "update": {
        if (incomingOp === "create") {
          throw errFact(`Illegal update -> create on "${res.name}" (${sKey}).`);
        }
        if (incomingOp === "delete") {
          existing.op = "delete";
          existing.key = existing.initialKey;
          existing.moved = false;
          this.#mergeMetadata(existing, fact, frame, versionKey);
          this.#markDelta(res.name, fact.aspects, "delete");
          return;
        }
        existing.key = kTo;
        existing.moved = hasParentMoved(res, existing.initialKey, kTo);
        this.#mergeMetadata(existing, fact, frame, versionKey);
        this.#markDelta(res.name, fact.aspects, "update");
        return;
      }

      case "delete": {
        if (incomingOp === "create") {
          existing.op = "update";
          existing.key = kTo;
          existing.moved = hasParentMoved(res, existing.initialKey, kTo);
          this.#mergeMetadata(existing, fact, frame, versionKey);
          this.#markDelta(res.name, fact.aspects, "update");
          return;
        }
        throw errFact(`Illegal delete -> ${incomingOp} on "${res.name}" (${sKey}).`);
      }
    }
  }

  #mergeMetadata(
    existing: MutableFactEntry,
    fact: FactRecord,
    frame: JournalFrame,
    versionKey: string
  ): void {
    if (fact.aspects) {
      for (const a of fact.aspects) existing.aspects.add(a);
    }
    if (fact.entityVersion !== undefined) {
      existing.entityVersion = fact.entityVersion;
      frame.entityVersions.set(versionKey, fact.entityVersion);
    }
    if (fact.detail !== undefined) {
      existing.detail =
        isPlainRecord(existing.detail) && isPlainRecord(fact.detail)
          ? { ...existing.detail, ...fact.detail }
          : fact.detail;
    }
  }

  #markDelta(
    resourceName: string,
    aspects: readonly string[] | undefined,
    op: EntityOp
  ): void {
    let slot = this.#delta.get(resourceName);
    if (!slot) {
      slot = { aspects: new Set(), ops: new Set() };
      this.#delta.set(resourceName, slot);
    }
    slot.ops.add(op);
    if (aspects) {
      for (const a of aspects) slot.aspects.add(a);
    }
  }
}

const GLOBAL_SCOPE = "*";

export type ResourceBatchState =
  | {
      readonly kind: "exact";
      readonly th: number;
      readonly keys: ReadonlyMap<string, unknown>;
      readonly counts: ReadonlyMap<string, number>;
    }
  | {
      readonly kind: "wildcard";
      readonly scopes: ReadonlySet<string>;
    };

export class CommittedBatchImpl implements CommittedChangeBatch {
  readonly epoch: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly states: ReadonlyMap<string, ResourceBatchState>;

  constructor(
    epoch: string,
    fromSeq: number,
    toSeq: number,
    states: ReadonlyMap<string, ResourceBatchState>
  ) {
    this.epoch = epoch;
    this.fromSeq = fromSeq;
    this.toSeq = toSeq;
    this.states = states;
  }

  overlaps(watched: readonly ResourceDescriptor<string, any, any>[]): boolean {
    for (const res of watched) {
      if (this.states.has(res.name)) return true;
    }
    return false;
  }

  affectedKeysOf<TKey>(res: ResourceDescriptor<string, TKey, any>): readonly TKey[] {
    const st = this.states.get(res.name);
    return !st || st.kind === "wildcard" ? [] : ([...st.keys.values()] as TKey[]);
  }

  match<TKey, R>(
    res: ResourceDescriptor<string, TKey, any>,
    handlers: {
      readonly onExact: (keys: readonly TKey[]) => R;
      readonly onWildcard: (parentScopes: readonly string[]) => R;
    }
  ): R {
    const st = this.states.get(res.name);
    if (!st) return handlers.onExact([]);
    return st.kind === "wildcard"
      ? handlers.onWildcard([...st.scopes])
      : handlers.onExact([...st.keys.values()] as TKey[]);
  }

  toWirePacket(): ChangeStreamPacket {
    const changes: ResourceChangeWire[] = [];
    for (const [resource, st] of this.states) {
      if (st.kind === "wildcard") {
        changes.push({ resource, kind: "wildcard", scopes: [...st.scopes] });
      } else if (st.keys.size > 0) {
        changes.push({ resource, kind: "exact", keys: [...st.keys.keys()] });
      }
    }
    return { epoch: this.epoch, fromSeq: this.fromSeq, toSeq: this.toSeq, changes };
  }
}

function extractParentScopes(
  res: ResourceDescriptor<string, any, any>,
  key: unknown
): readonly string[] {
  const belongsTo = res.config.belongsTo;
  if (!belongsTo) return [GLOBAL_SCOPE];
  const scopes = Object.values(belongsTo).map((e) =>
    e.resource.config.serializeKey(e.mapKey(key))
  );
  return scopes.length > 0 ? scopes : [GLOBAL_SCOPE];
}

export function projectCommittedBatch(
  journal: TransactionJournal,
  graph: CompiledResourceGraph,
  epoch: string,
  seq: number,
  defaultCoalesceThreshold: number
): CommittedBatchImpl {
  const exactMaps: Map<string, Map<string, unknown>> = new Map();
  const scopeCounts: Map<string, Map<string, number>> = new Map();
  const wildcardScopes: Map<string, Set<string>> = new Map();

  const addWildcard = (resName: string, scope: string): void => {
    exactMaps.delete(resName);
    scopeCounts.delete(resName);
    let set = wildcardScopes.get(resName);
    if (!set) {
      set = new Set();
      wildcardScopes.set(resName, set);
    }
    set.add(scope);
  };

  const addTouchKey = (res: ResourceDescriptor<string, any, any>, key: unknown): void => {
    const resName = res.name;
    const threshold = res.config.coalesceThreshold ?? defaultCoalesceThreshold;
    const scopes = extractParentScopes(res, key);

    if (wildcardScopes.has(resName)) {
      const set = wildcardScopes.get(resName)!;
      for (const sc of scopes) set.add(sc);
      return;
    }

    const sKey = res.config.serializeKey(key);
    let kMap = exactMaps.get(resName);
    if (!kMap) {
      kMap = new Map();
      exactMaps.set(resName, kMap);
    }
    if (kMap.has(sKey)) return;

    let cMap = scopeCounts.get(resName);
    if (!cMap) {
      cMap = new Map();
      scopeCounts.set(resName, cMap);
    }

    let exceeded = false;
    for (const sc of scopes) {
      const nextCount = (cMap.get(sc) ?? 0) + 1;
      cMap.set(sc, nextCount);
      if (nextCount > threshold) exceeded = true;
    }

    if (exceeded) {
      for (const sc of new Set([...cMap.keys(), ...scopes])) addWildcard(resName, sc);
      return;
    }

    kMap.set(sKey, key);
  };

  for (const res of graph.propagationOrder) {
    if (journal.isBulkSummary(res)) {
      addWildcard(res.name, GLOBAL_SCOPE);
    } else {
      for (const entry of journal.entriesOf(res)) {
        addTouchKey(res, entry.key);
        if (res.config.belongsTo) {
          for (const edge of Object.values(res.config.belongsTo)) {
            if (entry.op !== "create") addTouchKey(edge.resource, edge.mapKey(entry.initialKey));
            if (entry.op !== "delete") addTouchKey(edge.resource, edge.mapKey(entry.key));
          }
        }
      }
    }

    if (
      (wildcardScopes.has(res.name) || (exactMaps.get(res.name)?.size ?? 0) > 0) &&
      res.config.cascadesTo
    ) {
      for (const target of res.config.cascadesTo) addWildcard(target.name, GLOBAL_SCOPE);
    }
  }

  const states: Map<string, ResourceBatchState> = new Map();
  for (const [resName, scopes] of wildcardScopes) {
    states.set(resName, { kind: "wildcard", scopes });
  }
  for (const [resName, kMap] of exactMaps) {
    if (kMap.size > 0) {
      states.set(resName, {
        kind: "exact",
        th: graph.byName.get(resName)?.config.coalesceThreshold ?? defaultCoalesceThreshold,
        keys: kMap,
        counts: scopeCounts.get(resName) ?? new Map(),
      });
    }
  }

  return new CommittedBatchImpl(epoch, seq, seq, states);
}

export function mergeCommittedBatches(
  older: CommittedBatchImpl,
  newer: CommittedBatchImpl
): CommittedBatchImpl {
  const merged: Map<string, ResourceBatchState> = new Map(older.states);
  const scopesOf = (st: ResourceBatchState): Iterable<string> =>
    st.kind === "wildcard" ? st.scopes : st.counts.keys();

  for (const [resName, nextState] of newer.states) {
    const prevState = merged.get(resName);
    if (!prevState) {
      merged.set(resName, nextState);
      continue;
    }

    if (prevState.kind === "wildcard" || nextState.kind === "wildcard") {
      const scopes = new Set<string>([...scopesOf(prevState), ...scopesOf(nextState)]);
      if (scopes.size === 0) scopes.add(GLOBAL_SCOPE);
      merged.set(resName, { kind: "wildcard", scopes });
      continue;
    }

    const unionKeys = new Map<string, unknown>([...prevState.keys, ...nextState.keys]);
    const th = Math.min(prevState.th, nextState.th);
    if (unionKeys.size > th) {
      const scopes = new Set<string>([...scopesOf(prevState), ...scopesOf(nextState)]);
      if (scopes.size === 0) scopes.add(GLOBAL_SCOPE);
      merged.set(resName, { kind: "wildcard", scopes });
    } else {
      const unionCounts = new Map<string, number>(prevState.counts);
      for (const [sc, cnt] of nextState.counts) {
        unionCounts.set(sc, Math.max(unionCounts.get(sc) ?? 0, cnt));
      }
      merged.set(resName, {
        kind: "exact",
        th,
        keys: unionKeys,
        counts: unionCounts,
      });
    }
  }

  return new CommittedBatchImpl(
    newer.epoch,
    Math.min(older.fromSeq, newer.fromSeq),
    Math.max(older.toSeq, newer.toSeq),
    merged
  );
}

interface EncodedBatchPayload {
  readonly e: string;
  readonly f: number;
  readonly t: number;
  readonly items: ReadonlyArray<
    | {
        readonly r: string;
        readonly k: "e";
        readonly th: number;
        readonly ks: ReadonlyArray<readonly [string, unknown]>;
      }
    | {
        readonly r: string;
        readonly k: "w";
        readonly sc: readonly string[];
      }
  >;
}

export function encodeCommittedBatch(batch: CommittedBatchImpl): string {
  const items: EncodedBatchPayload["items"][number][] = [];
  for (const [r, st] of batch.states) {
    items.push(
      st.kind === "wildcard"
        ? { r, k: "w", sc: [...st.scopes] }
        : { r, k: "e", th: st.th, ks: [...st.keys.entries()] }
    );
  }
  return encodeStructured({ e: batch.epoch, f: batch.fromSeq, t: batch.toSeq, items });
}

export function decodeCommittedBatch(encoded: string): CommittedBatchImpl {
  const p = decodeStructured<EncodedBatchPayload>(encoded);
  const states: Map<string, ResourceBatchState> = new Map();
  for (const item of p.items) {
    states.set(
      item.r,
      item.k === "w"
        ? { kind: "wildcard", scopes: new Set(item.sc) }
        : {
            kind: "exact",
            th: item.th,
            keys: new Map(item.ks),
            counts: new Map(),
          }
    );
  }
  return new CommittedBatchImpl(p.e, p.f, p.t, states);
}
