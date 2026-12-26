import { DEFAULT_FIELD_NAME, resolveReconcilerConfig } from "./config.ts";
import { EntityCoordinator } from "./entity-coordinator.ts";
import { defaultReconcilerEnv } from "./env.ts";
import { FieldStateMachine } from "./field-machine.ts";
import type {
  ActiveFieldSnapshot,
  FieldMachineState,
  FieldRegistrationOptions,
  PendingFieldEntry,
  ReconcilerConfig,
  ReconcilerEnvironment,
  ReconcilerObserver,
  ReconcilerSummary,
  ResolvedReconcilerConfig,
  SaveEntityPatchFn,
} from "./types.ts";

const KEY_SEPARATOR = "\u0000";

const EMPTY_SUMMARY: ReconcilerSummary = Object.freeze({
  dirtyCount: 0,
  inflightCount: 0,
  errorCount: 0,
  conflictCount: 0,
});

function summariesEqual(a: ReconcilerSummary, b: ReconcilerSummary): boolean {
  return (
    a.dirtyCount === b.dirtyCount &&
    a.inflightCount === b.inflightCount &&
    a.errorCount === b.errorCount &&
    a.conflictCount === b.conflictCount
  );
}

export interface ReconcilerStoreOptions {
  readonly config?: ReconcilerConfig;
  readonly env?: ReconcilerEnvironment;
  readonly observer?: ReconcilerObserver;
  /** 可选：全局整行多列合并 Patch 处理器；配置后同一实体同行多列并发修改将自动合并为单次原子保存请求 */
  readonly onSaveEntityPatch?: SaveEntityPatchFn;
}

export function buildFieldCompositeKey(
  entityKey: string,
  fieldName: string = DEFAULT_FIELD_NAME
): string {
  return `${entityKey}${KEY_SEPARATOR}${fieldName}`;
}

export class ReconcilerStore {
  readonly #config: ResolvedReconcilerConfig;
  readonly #env: ReconcilerEnvironment;
  readonly #observer: ReconcilerObserver | undefined;
  readonly #onSaveEntityPatch: SaveEntityPatchFn | undefined;

  /** 分离订阅表与状态机池：5,000 干净单元格挂载时仅写 #listenersMap，#machinesMap.size === 0 */
  readonly #listenersMap: Map<string, Set<() => void>> = new Map();
  readonly #machinesMap: Map<string, FieldStateMachine<any>> = new Map();
  readonly #coordinatorsMap: Map<string, EntityCoordinator> = new Map();

  readonly #summaryListeners: Set<() => void> = new Set();
  readonly #summaryCache: Map<string, ReconcilerSummary> = new Map();

  constructor(options?: ReconcilerStoreOptions) {
    this.#config = resolveReconcilerConfig(options?.config);
    this.#env = options?.env ?? defaultReconcilerEnv;
    this.#observer = options?.observer;
    this.#onSaveEntityPatch = options?.onSaveEntityPatch;
  }

  get activeMachineCount(): number {
    return this.#machinesMap.size;
  }

  subscribeField(compositeKey: string, listener: () => void): () => void {
    let set = this.#listenersMap.get(compositeKey);
    if (!set) {
      set = new Set();
      this.#listenersMap.set(compositeKey, set);
    }
    set.add(listener);

    return (): void => {
      const currentSet = this.#listenersMap.get(compositeKey);
      if (currentSet) {
        currentSet.delete(listener);
        if (currentSet.size === 0) {
          this.#listenersMap.delete(compositeKey);
        }
      }
      const machine = this.#machinesMap.get(compositeKey);
      if (machine) {
        this.#tryCollectGarbage(machine);
      }
    };
  }

  getFieldSnapshot<TValue>(compositeKey: string): FieldMachineState<TValue> | null {
    const machine = this.#machinesMap.get(compositeKey) as FieldStateMachine<TValue> | undefined;
    return machine ? machine.getState() : null;
  }

  syncServerSnapshot<TValue>(options: FieldRegistrationOptions<TValue>): void {
    const found = this.#findMachine(options);
    if (!found) {
      return;
    }
    found.machine.updateOptions(options, this.#config);
    found.machine.receiveServerSnapshot(options.serverValue, options.serverVersion, true);
    this.#tryCollectGarbage(found.machine);
  }

  editField<TValue>(options: FieldRegistrationOptions<TValue>, nextValue: TValue): void {
    const machine = this.#getOrCreateMachine(options);
    machine.edit(nextValue);
    this.#tryCollectGarbage(machine);
  }

  compositionStartField<TValue>(options: FieldRegistrationOptions<TValue>): void {
    this.#getOrCreateMachine(options).compositionStart();
  }

  compositionEndField<TValue>(options: FieldRegistrationOptions<TValue>, finalValue: TValue): void {
    const machine = this.#getOrCreateMachine(options);
    machine.compositionEnd(finalValue);
    this.#tryCollectGarbage(machine);
  }

  focusField<TValue>(options: FieldRegistrationOptions<TValue>): void {
    this.#getOrCreateMachine(options).focus();
  }

  blurField<TValue>(options: FieldRegistrationOptions<TValue>): void {
    const found = this.#findMachine(options);
    if (!found) {
      return;
    }
    found.machine.updateOptions(options, this.#config);
    if (found.machine.blur().shouldFlush) {
      void this.#getOrCreateCoordinator(options.entityKey).enqueueSave(found.fieldName);
    } else {
      this.#tryCollectGarbage(found.machine);
    }
  }

  /**
   * 绑定视图卸载或无 key 动态切换 entityKey 时调用：
   * 自动解除聚焦态、延迟规范化标记与悬空输入法冻结态，按需触发 flushOnBlur 并允许享元状态机立即被 GC 回收。
   */
  detachFieldView<TValue>(options: FieldRegistrationOptions<TValue>): void {
    const found = this.#findMachine(options);
    if (!found) {
      return;
    }
    found.machine.updateOptions(options, this.#config);
    if (found.machine.detachView().shouldFlush) {
      void this.#getOrCreateCoordinator(options.entityKey).enqueueSave(found.fieldName);
    } else {
      this.#tryCollectGarbage(found.machine);
    }
  }

  flushField<TValue>(options: FieldRegistrationOptions<TValue>): Promise<void> {
    const found = this.#findMachine(options);
    if (!found) {
      return Promise.resolve();
    }
    found.machine.updateOptions(options, this.#config);
    return this.#getOrCreateCoordinator(options.entityKey).enqueueSave(found.fieldName);
  }

  acceptRemoteField<TValue>(options: FieldRegistrationOptions<TValue>): void {
    const found = this.#findMachine(options);
    if (!found) {
      return;
    }
    found.machine.acceptRemote();
    this.#tryCollectGarbage(found.machine);
  }

  forceOverwriteField<TValue>(options: FieldRegistrationOptions<TValue>): Promise<void> {
    const found = this.#findMachine(options);
    if (!found) {
      return Promise.resolve();
    }
    found.machine.updateOptions(options, this.#config);
    if (!found.machine.prepareForceOverwrite()) {
      this.#tryCollectGarbage(found.machine);
      return Promise.resolve();
    }
    return this.#getOrCreateCoordinator(options.entityKey).enqueueSave(found.fieldName);
  }

  resolveConflictField<TValue>(
    options: FieldRegistrationOptions<TValue>,
    mergedValue: TValue
  ): Promise<void> {
    const found = this.#findMachine(options);
    if (!found) {
      return Promise.resolve();
    }
    found.machine.updateOptions(options, this.#config);
    if (!found.machine.prepareResolveConflict(mergedValue)) {
      this.#tryCollectGarbage(found.machine);
      return Promise.resolve();
    }
    return this.#getOrCreateCoordinator(options.entityKey).enqueueSave(found.fieldName);
  }

  subscribeSummary(listener: () => void): () => void {
    this.#summaryListeners.add(listener);
    return (): void => {
      this.#summaryListeners.delete(listener);
    };
  }

  getSummary(prefix: string = ""): ReconcilerSummary {
    const computed = this.#computeSummary(prefix);
    if (summariesEqual(computed, EMPTY_SUMMARY)) {
      this.#summaryCache.set(prefix, EMPTY_SUMMARY);
      return EMPTY_SUMMARY;
    }

    const cached = this.#summaryCache.get(prefix);
    if (cached && summariesEqual(cached, computed)) {
      return cached;
    }

    const frozen = Object.freeze(computed);
    this.#summaryCache.set(prefix, frozen);
    return frozen;
  }

  listPendingEntries(prefix: string = ""): readonly PendingFieldEntry[] {
    const result: PendingFieldEntry[] = [];
    for (const machine of this.#machinesMap.values()) {
      if (prefix.length > 0 && !machine.entityKey.startsWith(prefix)) {
        continue;
      }
      const s = machine.getState();
      const isSaving = s.inflight !== null || s.isRetrying;
      const hasError = s.error !== null;
      const hasConflict = s.conflict !== null;
      if (s.isDirty || isSaving || hasError || hasConflict) {
        result.push({
          compositeKey: machine.compositeKey,
          entityKey: machine.entityKey,
          fieldName: machine.fieldName,
          isDirty: s.isDirty,
          isSaving,
          hasError,
          hasConflict,
        });
      }
    }
    return result;
  }

  /** 返回当前内存中所有活跃字段状态机的只读诊断快照（供 DevTools 或集成诊断检视） */
  inspectActiveFields(prefix: string = ""): readonly ActiveFieldSnapshot[] {
    const snapshots: ActiveFieldSnapshot[] = [];
    for (const machine of this.#machinesMap.values()) {
      if (prefix.length > 0 && !machine.entityKey.startsWith(prefix)) {
        continue;
      }
      snapshots.push({
        compositeKey: machine.compositeKey,
        entityKey: machine.entityKey,
        fieldName: machine.fieldName,
        state: machine.getState(),
      });
    }
    return snapshots;
  }

  clearScope(prefix: string): void {
    const affectedKeys: string[] = [];
    for (const [compositeKey, machine] of this.#machinesMap) {
      if (prefix.length === 0 || machine.entityKey.startsWith(prefix)) {
        machine.dispose();
        this.#machinesMap.delete(compositeKey);
        affectedKeys.push(compositeKey);
      }
    }
    for (const [entityKey, coordinator] of this.#coordinatorsMap) {
      if (prefix.length === 0 || entityKey.startsWith(prefix)) {
        coordinator.disposeAll();
        this.#coordinatorsMap.delete(entityKey);
      }
    }
    for (const key of affectedKeys) {
      this.#notifyFieldListeners(key);
    }
    this.#notifySummariesIfChanged();
  }

  #findMachine<TValue>(
    options: FieldRegistrationOptions<TValue>
  ): { readonly fieldName: string; readonly machine: FieldStateMachine<TValue> } | undefined {
    const fieldName = options.fieldName ?? DEFAULT_FIELD_NAME;
    const compositeKey = buildFieldCompositeKey(options.entityKey, fieldName);
    const machine = this.#machinesMap.get(compositeKey) as FieldStateMachine<TValue> | undefined;
    return machine ? { fieldName, machine } : undefined;
  }

  #getOrCreateMachine<TValue>(
    options: FieldRegistrationOptions<TValue>
  ): FieldStateMachine<TValue> {
    const fieldName = options.fieldName ?? DEFAULT_FIELD_NAME;
    const compositeKey = buildFieldCompositeKey(options.entityKey, fieldName);
    const existing = this.#machinesMap.get(compositeKey) as FieldStateMachine<TValue> | undefined;
    if (existing) {
      existing.updateOptions(options, this.#config);
      return existing;
    }

    const coordinator = this.#getOrCreateCoordinator(options.entityKey);
    const entityKey = options.entityKey;
    const machine = new FieldStateMachine<TValue>(
      compositeKey,
      fieldName,
      options,
      this.#config,
      this.#env,
      {
        onStateChanged: () => {
          this.#notifyFieldListeners(compositeKey);
          this.#notifySummariesIfChanged();
        },
        onRequestSave: (targetFieldName) => {
          void coordinator.enqueueSave(targetFieldName);
        },
        onConflict: (conflict) => {
          this.#observer?.onConflict?.({ entityKey, fieldName, conflict });
        },
        onSaveError: (error, attempts, willRetry) => {
          this.#observer?.onSaveError?.({ entityKey, fieldName, error, attempts, willRetry });
        },
      }
    );

    this.#machinesMap.set(compositeKey, machine);
    coordinator.registerField(machine);
    return machine;
  }

  #getOrCreateCoordinator(entityKey: string): EntityCoordinator {
    let coordinator = this.#coordinatorsMap.get(entityKey);
    if (!coordinator) {
      coordinator = new EntityCoordinator(
        entityKey,
        (machine) => {
          this.#tryCollectGarbage(machine);
        },
        this.#onSaveEntityPatch
      );
      this.#coordinatorsMap.set(entityKey, coordinator);
    }
    return coordinator;
  }

  #tryCollectGarbage(machine: FieldStateMachine<any>): void {
    const listeners = this.#listenersMap.get(machine.compositeKey);
    if (!machine.canCollectGarbage(listeners !== undefined && listeners.size > 0)) {
      return;
    }

    machine.dispose();
    this.#machinesMap.delete(machine.compositeKey);
    const coordinator = this.#coordinatorsMap.get(machine.entityKey);
    if (coordinator) {
      coordinator.unregisterField(machine.fieldName);
      if (coordinator.isEmpty()) {
        this.#coordinatorsMap.delete(machine.entityKey);
      }
    }
    this.#notifyFieldListeners(machine.compositeKey);
    this.#notifySummariesIfChanged();
  }

  #computeSummary(prefix: string): ReconcilerSummary {
    let dirtyCount = 0;
    let inflightCount = 0;
    let errorCount = 0;
    let conflictCount = 0;

    for (const machine of this.#machinesMap.values()) {
      if (prefix.length > 0 && !machine.entityKey.startsWith(prefix)) {
        continue;
      }
      const s = machine.getState();
      if (s.isDirty) dirtyCount += 1;
      if (s.inflight !== null || s.isRetrying) inflightCount += 1;
      if (s.error !== null) errorCount += 1;
      if (s.conflict !== null) conflictCount += 1;
    }

    return { dirtyCount, inflightCount, errorCount, conflictCount };
  }

  #notifyFieldListeners(compositeKey: string): void {
    const set = this.#listenersMap.get(compositeKey);
    if (set) {
      for (const listener of set) {
        listener();
      }
    }
  }

  #notifySummariesIfChanged(): void {
    let anyChanged = false;
    if (this.#summaryCache.size === 0) {
      anyChanged = !summariesEqual(this.#computeSummary(""), EMPTY_SUMMARY);
    } else {
      for (const [prefix, prev] of this.#summaryCache.entries()) {
        const next = this.#computeSummary(prefix);
        if (!summariesEqual(next, prev)) {
          this.#summaryCache.set(
            prefix,
            summariesEqual(next, EMPTY_SUMMARY) ? EMPTY_SUMMARY : Object.freeze(next)
          );
          anyChanged = true;
        }
      }
    }
    if (anyChanged) {
      for (const listener of this.#summaryListeners) {
        listener();
      }
    }
  }
}

export function createReconcilerStore(options?: ReconcilerStoreOptions): ReconcilerStore {
  return new ReconcilerStore(options);
}
