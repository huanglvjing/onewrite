import { decodeStructured, encodeStructured } from "./codec.ts";
import { DEFAULT_SCOPE_ID } from "./config.ts";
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

interface DeltaSlot {
  readonly aspects: Set<string>;
  readonly ops: Set<EntityOp>;
}

interface SavepointUndoFrame {
  readonly entries: Map<string, Map<string, MutableFactEntry | undefined>>;
  readonly bulkUpgrades: Map<string, Map<string, MutableFactEntry>>;
  readonly versions: Map<string, number | undefined>;
  readonly deltas: Map<string, DeltaSlot | undefined>;
  readonly prevUniqueCount: number;
  readonly rollbacks: Array<() => void | Promise<void>>;
}

export interface DirtyRoundSignal {
  readonly aspects: ReadonlySet<string>;
  readonly ops: ReadonlySet<EntityOp>;
}

function cloneEntry(entry: MutableFactEntry): MutableFactEntry {
  return {
    ...entry,
    aspects: new Set(entry.aspects),
  };
}

function cloneDeltaSlot(slot: DeltaSlot): DeltaSlot {
  return {
    aspects: new Set(slot.aspects),
    ops: new Set(slot.ops),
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
  readonly #entriesByRes: Map<string, Map<string, MutableFactEntry>> = new Map();
  readonly #bulkSummaryRes: Set<string> = new Set();
  readonly #entityVersions: Map<string, number> = new Map();
  readonly #rootRollbacks: Array<() => void | Promise<void>> = [];
  readonly #spStack: SavepointUndoFrame[] = [];
  #delta: Map<string, DeltaSlot> = new Map();
  #uniqueCount = 0;

  readonly #maxFacts: number;
  readonly #canSummarizeRes: (resName: string) => boolean;
  readonly #onSeen: (res: ResourceDescriptor<string, any, any>) => void;

  constructor(
    maxFacts: number,
    canSummarizeRes: boolean | ((resName: string) => boolean),
    onSeen: (res: ResourceDescriptor<string, any, any>) => void
  ) {
    this.#maxFacts = maxFacts;
    this.#canSummarizeRes =
      typeof canSummarizeRes === "function" ? canSummarizeRes : () => canSummarizeRes;
    this.#onSeen = onSeen;
  }

  #topSp(): SavepointUndoFrame | undefined {
    return this.#spStack[this.#spStack.length - 1];
  }

  #recordEntryUndo(resName: string, sKey: string): void {
    const sp = this.#topSp();
    if (!sp || sp.bulkUpgrades.has(resName)) {
      return;
    }
    let resUndo = sp.entries.get(resName);
    if (!resUndo) {
      resUndo = new Map();
      sp.entries.set(resName, resUndo);
    }
    if (!resUndo.has(sKey)) {
      const existing = this.#entriesByRes.get(resName)?.get(sKey);
      resUndo.set(sKey, existing ? cloneEntry(existing) : undefined);
    }
  }

  #recordBulkUpgradeUndo(resName: string, prevMap: Map<string, MutableFactEntry>): void {
    const sp = this.#topSp();
    if (!sp || sp.bulkUpgrades.has(resName)) {
      return;
    }
    const snapshot: Map<string, MutableFactEntry> = new Map();
    const priorEntryUndos = sp.entries.get(resName);
    for (const [k, entry] of prevMap) {
      snapshot.set(k, cloneEntry(entry));
    }
    if (priorEntryUndos) {
      for (const [k, orig] of priorEntryUndos) {
        if (orig === undefined) {
          snapshot.delete(k);
        } else {
          snapshot.set(k, orig);
        }
      }
      sp.entries.delete(resName);
    }
    sp.bulkUpgrades.set(resName, snapshot);
  }

  #recordVersionUndo(versionKey: string): void {
    const sp = this.#topSp();
    if (sp && !sp.versions.has(versionKey)) {
      sp.versions.set(versionKey, this.#entityVersions.get(versionKey));
    }
  }

  #recordDeltaUndo(resName: string): void {
    const sp = this.#topSp();
    if (sp && !sp.deltas.has(resName)) {
      const existing = this.#delta.get(resName);
      sp.deltas.set(resName, existing ? cloneDeltaSlot(existing) : undefined);
    }
  }

  pushSp(): void {
    this.#spStack.push({
      entries: new Map(),
      bulkUpgrades: new Map(),
      versions: new Map(),
      deltas: new Map(),
      prevUniqueCount: this.#uniqueCount,
      rollbacks: [],
    });
  }

  commitSp(): void {
    const child = this.#spStack.pop();
    if (!child) {
      return;
    }
    const parent = this.#topSp();
    if (!parent) {
      if (child.rollbacks.length > 0) {
        this.#rootRollbacks.push(...child.rollbacks);
      }
      return;
    }

    // Hoist child undo snapshots into parent savepoint frame (O(delta) only for keys touched in child!)
    for (const [resName, snapMap] of child.bulkUpgrades) {
      if (!parent.bulkUpgrades.has(resName)) {
        const mergedSnap = new Map(snapMap);
        const parentEntries = parent.entries.get(resName);
        if (parentEntries) {
          for (const [k, orig] of parentEntries) {
            if (orig === undefined) {
              mergedSnap.delete(k);
            } else {
              mergedSnap.set(k, orig);
            }
          }
          parent.entries.delete(resName);
        }
        parent.bulkUpgrades.set(resName, mergedSnap);
      }
    }
    for (const [resName, childResUndo] of child.entries) {
      if (parent.bulkUpgrades.has(resName)) {
        continue;
      }
      let parentResUndo = parent.entries.get(resName);
      if (!parentResUndo) {
        parentResUndo = new Map();
        parent.entries.set(resName, parentResUndo);
      }
      for (const [k, orig] of childResUndo) {
        if (!parentResUndo.has(k)) {
          parentResUndo.set(k, orig);
        }
      }
    }
    for (const [vk, origVer] of child.versions) {
      if (!parent.versions.has(vk)) {
        parent.versions.set(vk, origVer);
      }
    }
    for (const [resName, origDelta] of child.deltas) {
      if (!parent.deltas.has(resName)) {
        parent.deltas.set(resName, origDelta);
      }
    }
    if (child.rollbacks.length > 0) {
      parent.rollbacks.push(...child.rollbacks);
    }
  }

  rollbackSp(): readonly (() => void | Promise<void>)[] {
    const discarded = this.#spStack.pop();
    if (!discarded) {
      return [];
    }

    for (const [resName, snapMap] of discarded.bulkUpgrades) {
      this.#bulkSummaryRes.delete(resName);
      this.#entriesByRes.set(resName, snapMap);
    }
    for (const [resName, resUndo] of discarded.entries) {
      let targetMap = this.#entriesByRes.get(resName);
      if (!targetMap) {
        targetMap = new Map();
        this.#entriesByRes.set(resName, targetMap);
      }
      for (const [sKey, orig] of resUndo) {
        if (orig === undefined) {
          targetMap.delete(sKey);
        } else {
          targetMap.set(sKey, orig);
        }
      }
      if (targetMap.size === 0) {
        this.#entriesByRes.delete(resName);
      }
    }
    for (const [vk, origVer] of discarded.versions) {
      if (origVer === undefined) {
        this.#entityVersions.delete(vk);
      } else {
        this.#entityVersions.set(vk, origVer);
      }
    }
    for (const [resName, origDelta] of discarded.deltas) {
      if (origDelta === undefined) {
        this.#delta.delete(resName);
      } else {
        this.#delta.set(resName, origDelta);
      }
    }
    this.#uniqueCount = discarded.prevUniqueCount;

    return [...discarded.rollbacks].reverse();
  }

  popRollbacks(): readonly (() => void | Promise<void>)[] {
    const all: Array<() => void | Promise<void>> = [...this.#rootRollbacks];
    for (const frame of this.#spStack) {
      all.push(...frame.rollbacks);
    }
    this.#rootRollbacks.length = 0;
    this.#spStack.length = 0;
    return all.reverse();
  }

  addRb(fn: () => void | Promise<void>): void {
    const sp = this.#topSp();
    if (sp) {
      sp.rollbacks.push(fn);
    } else {
      this.#rootRollbacks.push(fn);
    }
  }

  isEmpty(): boolean {
    return this.#uniqueCount === 0 && this.#bulkSummaryRes.size === 0;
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
    const versionKey = `${res.name}:${sKey}`;
    this.#recordVersionUndo(versionKey);
    this.#entityVersions.set(versionKey, newVersion);
    const existing = this.#entriesByRes.get(res.name)?.get(sKey);
    if (existing) {
      this.#recordEntryUndo(res.name, sKey);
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
    const map = this.#entriesByRes.get(res.name);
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
    const map = this.#entriesByRes.get(res.name);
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
    return this.#bulkSummaryRes.has(res.name);
  }

  get entityVersions(): Readonly<Record<string, number>> {
    return Object.fromEntries(this.#entityVersions);
  }

  #applyOne(fact: FactRecord): void {
    const res = fact.resource;
    this.#onSeen(res);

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
    if (this.#bulkSummaryRes.has(res.name)) {
      this.#markDelta(res.name, fact.aspects, effectiveOp);
      return;
    }

    let resMap = this.#entriesByRes.get(res.name);
    if (!resMap) {
      resMap = new Map();
      this.#entriesByRes.set(res.name, resMap);
    }

    const existing = resMap.get(sKey);
    const versionKey = `${res.name}:${sKey}`;

    if (existing === undefined) {
      if (this.#uniqueCount >= this.#maxFacts) {
        if (!this.#canSummarizeRes(res.name)) {
          throw new OneWriteError(
            "EXACT_LEDGER_OVERFLOW",
            `Exceeded maxExactFactsPerTx (${String(this.#maxFacts)}) on "${res.name}".`
          );
        }
        this.#recordBulkUpgradeUndo(res.name, resMap);
        this.#uniqueCount -= resMap.size;
        resMap.clear();
        this.#bulkSummaryRes.add(res.name);
        this.#markDelta(res.name, fact.aspects, effectiveOp);
        return;
      }

      this.#recordEntryUndo(res.name, sKey);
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
      this.#uniqueCount += 1;
      if (fact.entityVersion !== undefined) {
        this.#recordVersionUndo(versionKey);
        this.#entityVersions.set(versionKey, fact.entityVersion);
      }
      this.#markDelta(res.name, fact.aspects, effectiveOp);
      return;
    }

    this.#recordEntryUndo(res.name, sKey);

    switch (existing.op) {
      case "create": {
        if (incomingOp === "create") {
          throw errFact(`Illegal create -> create on "${res.name}" (${sKey}).`);
        }
        if (incomingOp === "delete") {
          resMap.delete(sKey);
          this.#uniqueCount -= 1;
          this.#recordVersionUndo(versionKey);
          this.#entityVersions.delete(versionKey);
          return;
        }
        existing.initialKey = kTo;
        existing.key = kTo;
        existing.moved = false;
        this.#mergeMetadata(existing, fact, versionKey);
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
          this.#mergeMetadata(existing, fact, versionKey);
          this.#markDelta(res.name, fact.aspects, "delete");
          return;
        }
        existing.key = kTo;
        existing.moved = hasParentMoved(res, existing.initialKey, kTo);
        this.#mergeMetadata(existing, fact, versionKey);
        this.#markDelta(res.name, fact.aspects, "update");
        return;
      }

      case "delete": {
        if (incomingOp === "create") {
          existing.op = "update";
          existing.key = kTo;
          existing.moved = hasParentMoved(res, existing.initialKey, kTo);
          this.#mergeMetadata(existing, fact, versionKey);
          this.#markDelta(res.name, fact.aspects, "update");
          return;
        }
        throw errFact(`Illegal delete -> ${incomingOp} on "${res.name}" (${sKey}).`);
      }
    }
  }

  #mergeMetadata(existing: MutableFactEntry, fact: FactRecord, versionKey: string): void {
    if (fact.aspects) {
      for (const a of fact.aspects) existing.aspects.add(a);
    }
    if (fact.entityVersion !== undefined) {
      existing.entityVersion = fact.entityVersion;
      this.#recordVersionUndo(versionKey);
      this.#entityVersions.set(versionKey, fact.entityVersion);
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
    this.#recordDeltaUndo(resourceName);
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
  readonly scopeId: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly states: ReadonlyMap<string, ResourceBatchState>;

  constructor(
    epoch: string,
    fromSeq: number,
    toSeq: number,
    states: ReadonlyMap<string, ResourceBatchState>,
    scopeId: string = DEFAULT_SCOPE_ID
  ) {
    this.epoch = epoch;
    this.scopeId = scopeId;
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
    return {
      epoch: this.epoch,
      scopeId: this.scopeId,
      fromSeq: this.fromSeq,
      toSeq: this.toSeq,
      changes,
    };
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
  defaultCoalesceThreshold: number,
  scopeId: string = DEFAULT_SCOPE_ID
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

  return new CommittedBatchImpl(epoch, seq, seq, states, scopeId);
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
    merged,
    newer.scopeId
  );
}

interface EncodedBatchPayload {
  readonly e: string;
  readonly s?: string;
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
  return encodeStructured({
    e: batch.epoch,
    s: batch.scopeId,
    f: batch.fromSeq,
    t: batch.toSeq,
    items,
  });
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
  return new CommittedBatchImpl(p.e, p.f, p.t, states, p.s ?? DEFAULT_SCOPE_ID);
}
