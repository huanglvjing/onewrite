import type {
  ConflictStrategy,
  FieldConflict,
  FieldMachineState,
  FieldRegistrationOptions,
  InflightSave,
  ReconcilerCodedError,
  ReconcilerEnvironment,
  ResolvedReconcilerConfig,
  SaveEntityPatchFn,
  SaveFieldFn,
  SaveFieldResult,
} from "./types.ts";

export type FailureSettlementAction = "immediate-rebase" | "retrying" | "settled";

export interface MachineCallbacks {
  readonly onStateChanged: () => void;
  readonly onRequestSave: (fieldName: string) => void;
  readonly onConflict?: (conflict: FieldConflict<unknown>) => void;
  readonly onSaveError?: (error: unknown, attempts: number, willRetry: boolean) => void;
}

function isStructuredConflict(
  err: unknown
): err is ReconcilerCodedError & { readonly remoteVersion: number; readonly remoteValue: unknown } {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  const candidate = err as ReconcilerCodedError;
  return (
    candidate.code === "REVISION_CONFLICT" &&
    typeof candidate.remoteVersion === "number" &&
    "remoteValue" in candidate
  );
}

export class FieldStateMachine<TValue = unknown> {
  readonly compositeKey: string;
  readonly entityKey: string;
  readonly fieldName: string;

  readonly #env: ReconcilerEnvironment;
  readonly #callbacks: MachineCallbacks;
  #config!: ResolvedReconcilerConfig;

  #onSaveFn!: SaveFieldFn<TValue>;
  #onSaveEntityPatchFn: SaveEntityPatchFn | undefined;
  #isEqualFn!: (a: TValue, b: TValue) => boolean;
  #validateFn: ((value: TValue) => string | null) | undefined;
  #debounceMs!: number;
  #maxWaitMs: number | undefined;
  #flushOnBlur!: boolean;
  #conflictStrategy!: ConflictStrategy;
  #isRetryableErrorFn!: (error: unknown) => boolean;

  #debounceTimer: unknown = null;
  #maxWaitTimer: unknown = null;
  #retryTimer: unknown = null;
  #retryAttempts = 0;
  #latestObservedPropVersion: number;
  #state: FieldMachineState<TValue>;

  constructor(
    compositeKey: string,
    fieldName: string,
    options: FieldRegistrationOptions<TValue>,
    config: ResolvedReconcilerConfig,
    env: ReconcilerEnvironment,
    callbacks: MachineCallbacks
  ) {
    this.compositeKey = compositeKey;
    this.entityKey = options.entityKey;
    this.fieldName = fieldName;
    this.#env = env;
    this.#callbacks = callbacks;
    this.#latestObservedPropVersion = options.serverVersion;
    this.updateOptions(options, config);

    this.#state = Object.freeze({
      baseValue: options.serverValue,
      baseVersion: options.serverVersion,
      localValue: options.serverValue,
      isDirty: false,
      isFocused: false,
      isComposing: false,
      deferredCanonical: false,
      isRetrying: false,
      conflictRebaseCount: 0,
      validationError: null,
      inflight: null,
      pendingRemote: null,
      conflict: null,
      error: null,
    });
  }

  getState(): FieldMachineState<TValue> {
    return this.#state;
  }

  getOnSave(): SaveFieldFn<TValue> {
    return this.#onSaveFn;
  }

  getOnSaveEntityPatch(): SaveEntityPatchFn | undefined {
    return this.#onSaveEntityPatchFn;
  }

  updateOptions(options: FieldRegistrationOptions<TValue>, config: ResolvedReconcilerConfig): void {
    this.#config = config;
    this.#onSaveFn = options.onSave;
    this.#onSaveEntityPatchFn = options.onSaveEntityPatch;
    this.#isEqualFn = options.isEqual ?? Object.is;
    this.#validateFn = options.validate;
    this.#debounceMs = options.debounceMs ?? config.defaultDebounceMs;
    this.#maxWaitMs = options.maxWaitMs ?? config.defaultMaxWaitMs;
    this.#flushOnBlur = options.flushOnBlur ?? false;
    this.#conflictStrategy = options.conflictStrategy ?? config.defaultConflictStrategy;
    this.#isRetryableErrorFn = options.isRetryableError ?? config.isRetryableError;
  }

  isCleanAndIdle(): boolean {
    const s = this.#state;
    return (
      !s.isDirty &&
      !s.deferredCanonical &&
      !s.isFocused &&
      !s.isComposing &&
      s.inflight === null &&
      !s.isRetrying &&
      s.error === null &&
      s.conflict === null &&
      s.validationError === null
    );
  }

  canCollectGarbage(hasActiveListeners: boolean): boolean {
    if (!this.isCleanAndIdle()) {
      return false;
    }
    return !hasActiveListeners || this.#latestObservedPropVersion >= this.#state.baseVersion;
  }

  dispose(): void {
    this.#cancelAllTimers();
  }

  onSiblingSavedVersion(newEntityVersion: number): void {
    const s = this.#state;
    if (s.inflight === null && newEntityVersion > s.baseVersion) {
      this.#commitState({ ...s, baseVersion: newEntityVersion });
    }
  }

  receiveServerSnapshot(
    remoteValue: TValue,
    remoteVersion: number,
    fromPropSync: boolean = false
  ): void {
    if (fromPropSync && remoteVersion > this.#latestObservedPropVersion) {
      this.#latestObservedPropVersion = remoteVersion;
    }
    const s = this.#state;
    if (remoteVersion < s.baseVersion) {
      return;
    }

    if (s.inflight !== null) {
      if (s.pendingRemote === null || remoteVersion >= s.pendingRemote.version) {
        this.#commitState({
          ...s,
          pendingRemote: { value: remoteValue, version: remoteVersion },
        });
      }
      return;
    }

    if (!s.isDirty) {
      if (
        remoteVersion === s.baseVersion &&
        this.#isEqualFn(remoteValue, s.baseValue) &&
        (s.deferredCanonical ||
          (this.#isEqualFn(remoteValue, s.localValue) && s.error === null && s.conflict === null))
      ) {
        return;
      }
      this.#resetClean(remoteValue, remoteVersion);
      return;
    }

    if (this.#isEqualFn(remoteValue, s.localValue)) {
      this.#resetClean(remoteValue, remoteVersion);
      return;
    }

    if (remoteVersion > s.baseVersion) {
      if (this.#isEqualFn(remoteValue, s.baseValue)) {
        this.#commitState({ ...s, baseVersion: remoteVersion });
      } else {
        const conflict: FieldConflict<TValue> = {
          baseValue: s.baseValue,
          localValue: s.localValue,
          remoteValue,
          remoteVersion,
        };
        this.#cancelAllTimers();
        this.#retryAttempts = 0;
        this.#commitState({
          ...s,
          isRetrying: false,
          conflict,
        });
        this.#reportConflict(conflict);
      }
    }
  }

  compositionStart(): void {
    this.#cancelAllTimers();
    if (!this.#state.isComposing || this.#state.isRetrying) {
      this.#commitState({
        ...this.#state,
        isComposing: true,
        isRetrying: false,
      });
    }
  }

  edit(nextValue: TValue): void {
    this.#clearTimer("retry");
    this.#retryAttempts = 0;

    let nextBaseValue = this.#state.baseValue;
    let nextBaseVersion = this.#state.baseVersion;
    let nextConflict = this.#state.conflict;

    if (nextConflict !== null) {
      if (this.#conflictStrategy === "rebase-on-edit") {
        nextBaseValue = nextConflict.remoteValue;
        nextBaseVersion = nextConflict.remoteVersion;
        nextConflict = null;
      } else {
        nextConflict = { ...nextConflict, localValue: nextValue };
      }
    }

    const nextIsDirty = !this.#isEqualFn(nextValue, nextBaseValue);
    const nextValidationError = nextIsDirty && this.#validateFn ? this.#validateFn(nextValue) : null;

    this.#commitState({
      ...this.#state,
      baseValue: nextBaseValue,
      baseVersion: nextBaseVersion,
      localValue: nextValue,
      isDirty: nextIsDirty,
      deferredCanonical: false,
      isRetrying: false,
      conflictRebaseCount: 0,
      validationError: nextValidationError,
      conflict: nextConflict,
      error: null,
    });

    if (!this.#state.isComposing && nextConflict === null) {
      if (nextIsDirty && nextValidationError === null) {
        this.#scheduleDebounce();
      } else {
        this.#clearTimer("debounce");
        this.#clearTimer("maxWait");
      }
    }
  }

  compositionEnd(currentInputValue: TValue): void {
    if (this.#state.isComposing) {
      this.#state = Object.freeze({ ...this.#state, isComposing: false });
    }
    this.edit(currentInputValue);
  }

  beginInflightSave(): InflightSave<TValue> | null {
    const s = this.#state;
    if (s.isComposing || s.inflight !== null || s.conflict !== null || !s.isDirty) {
      return null;
    }
    const validationError = this.#validateFn ? this.#validateFn(s.localValue) : null;
    if (validationError !== null) {
      this.#cancelAllTimers();
      this.#commitState({ ...s, validationError, isRetrying: false });
      return null;
    }

    this.#cancelAllTimers();
    const inflight: InflightSave<TValue> = {
      sentValue: s.localValue,
      sentBaseValue: s.baseValue,
      expectedVersion: s.baseVersion,
      clientMutationId: this.#env.randomUUID(),
    };
    this.#commitState({
      ...s,
      inflight,
      isRetrying: false,
      validationError: null,
    });
    return inflight;
  }

  settleSaveSuccess(result: SaveFieldResult<TValue>): { readonly needsFollowUpSave: boolean } {
    const s = this.#state;
    if (s.inflight === null) {
      return { needsFollowUpSave: false };
    }

    const sentVal = s.inflight.sentValue;
    let canonicalVal = result.savedValue !== undefined ? result.savedValue : sentVal;
    const userTypedMore = !this.#isEqualFn(s.localValue, sentVal);
    const pending = s.pendingRemote;

    if (
      pending !== null &&
      pending.version === result.newVersion &&
      !this.#isEqualFn(pending.value, canonicalVal)
    ) {
      canonicalVal = pending.value;
    }

    let nextLocalValue = s.localValue;
    let nextDeferredCanonical = false;
    if (!userTypedMore) {
      if (!s.isFocused || this.#isEqualFn(canonicalVal, s.localValue)) {
        nextLocalValue = canonicalVal;
      } else {
        nextDeferredCanonical = true;
      }
    }

    const nextIsDirty = !this.#isEqualFn(nextLocalValue, canonicalVal) && !nextDeferredCanonical;
    this.#retryAttempts = 0;

    this.#commitState({
      ...s,
      baseValue: canonicalVal,
      baseVersion: result.newVersion,
      localValue: nextLocalValue,
      isDirty: nextIsDirty,
      deferredCanonical: nextDeferredCanonical,
      isRetrying: false,
      conflictRebaseCount: 0,
      inflight: null,
      pendingRemote: null,
      error: null,
    });

    if (pending !== null && pending.version > result.newVersion) {
      this.receiveServerSnapshot(pending.value, pending.version);
      return { needsFollowUpSave: false };
    }

    return { needsFollowUpSave: this.canFlushNow() };
  }

  settleSaveFailure(err: unknown): FailureSettlementAction {
    const s = this.#state;
    if (s.inflight === null) {
      return "settled";
    }
    const prevInflight = s.inflight;
    const pending = s.pendingRemote;

    if (isStructuredConflict(err)) {
      const rVer = err.remoteVersion;
      const rVal = err.remoteValue as TValue;

      if (this.#isEqualFn(rVal, prevInflight.sentBaseValue)) {
        const nextVersion = Math.max(s.baseVersion, rVer);
        const nextRebaseCount = s.conflictRebaseCount + 1;
        if (s.conflictRebaseCount < this.#config.defaultMaxConflictRebases) {
          this.#commitState({
            ...s,
            baseVersion: nextVersion,
            inflight: null,
            pendingRemote: null,
            isRetrying: false,
            conflictRebaseCount: nextRebaseCount,
          });
          return "immediate-rebase";
        }
        this.#commitState({
          ...s,
          baseVersion: nextVersion,
          inflight: null,
          pendingRemote: null,
          isRetrying: false,
          error: { cause: err, attempts: nextRebaseCount },
        });
        this.#reportSaveError(err, nextRebaseCount, false);
        return "settled";
      }

      if (this.#isEqualFn(rVal, s.localValue)) {
        this.#resetClean(rVal, Math.max(s.baseVersion, rVer));
        return "settled";
      }

      const conflict: FieldConflict<TValue> = {
        baseValue: prevInflight.sentBaseValue,
        localValue: s.localValue,
        remoteValue: rVal,
        remoteVersion: rVer,
      };
      this.#retryAttempts = 0;
      this.#commitState({
        ...s,
        inflight: null,
        pendingRemote: null,
        isRetrying: false,
        error: null,
        conflict,
      });
      this.#reportConflict(conflict);
      return "settled";
    }

    if (this.#isRetryableErrorFn(err) && this.#retryAttempts < this.#config.defaultMaxRetries) {
      this.#retryAttempts += 1;
      const delayMs = Math.min(
        this.#config.defaultRetryMaxMs,
        this.#config.defaultRetryBaseMs * 2 ** (this.#retryAttempts - 1)
      );

      this.#commitState({
        ...s,
        inflight: null,
        pendingRemote: null,
        isRetrying: true,
        error: null,
      });
      this.#reportSaveError(err, this.#retryAttempts, true);

      this.#clearTimer("retry");
      this.#retryTimer = this.#env.setTimeout(() => {
        this.#retryTimer = null;
        this.#callbacks.onRequestSave(this.fieldName);
      }, delayMs);

      if (pending !== null && pending.version > s.baseVersion) {
        this.receiveServerSnapshot(pending.value, pending.version);
      }
      return "retrying";
    }

    const totalAttempts = this.#retryAttempts + 1;
    this.#retryAttempts = 0;
    this.#commitState({
      ...s,
      inflight: null,
      pendingRemote: null,
      isRetrying: false,
      error: { cause: err, attempts: totalAttempts },
    });
    this.#reportSaveError(err, totalAttempts, false);
    if (pending !== null && pending.version > s.baseVersion) {
      this.receiveServerSnapshot(pending.value, pending.version);
    }
    return "settled";
  }

  acceptRemote(): void {
    const c = this.#state.conflict;
    if (c !== null) {
      this.#resetClean(c.remoteValue, c.remoteVersion);
    }
  }

  prepareForceOverwrite(): boolean {
    const c = this.#state.conflict;
    if (c === null) {
      return false;
    }
    return this.#resolveConflictWith(this.#state.localValue, c.remoteValue, c.remoteVersion, false);
  }

  prepareResolveConflict(mergedValue: TValue): boolean {
    const c = this.#state.conflict;
    if (c === null) {
      return false;
    }
    return this.#resolveConflictWith(mergedValue, c.remoteValue, c.remoteVersion, true);
  }

  focus(): void {
    if (!this.#state.isFocused) {
      this.#commitState({ ...this.#state, isFocused: true });
    }
  }

  blur(): { readonly shouldFlush: boolean } {
    if (!this.#state.isFocused && !this.#state.deferredCanonical) {
      return { shouldFlush: false };
    }
    const nextLocalValue = this.#state.deferredCanonical
      ? this.#state.baseValue
      : this.#state.localValue;
    const nextIsDirty = !this.#isEqualFn(nextLocalValue, this.#state.baseValue);
    this.#commitState({
      ...this.#state,
      isFocused: false,
      localValue: nextLocalValue,
      deferredCanonical: false,
      isDirty: nextIsDirty,
    });
    return { shouldFlush: this.#flushOnBlur && this.canFlushNow() };
  }

  /**
   * 视图卸载或无 key 动态切换 entityKey 时的生命周期清理：
   * 若组件在输入法组合态中途被卸载，先解除冻结的 isComposing 并重新评估防抖/失焦落盘，确保离屏脏草稿与享元 GC 绝不死锁。
   */
  detachView(): { readonly shouldFlush: boolean } {
    const wasComposing = this.#state.isComposing;
    if (wasComposing) {
      this.#state = Object.freeze({ ...this.#state, isComposing: false });
    }
    const blurOut = this.blur();
    if (blurOut.shouldFlush) {
      return blurOut;
    }
    if (wasComposing) {
      if (this.canFlushNow()) {
        this.#scheduleDebounce();
      } else {
        this.#callbacks.onStateChanged();
      }
    }
    return { shouldFlush: false };
  }

  canFlushNow(): boolean {
    const s = this.#state;
    return !s.isComposing && s.conflict === null && s.isDirty && s.validationError === null;
  }

  #resetClean(val: TValue, ver: number): void {
    this.#cancelAllTimers();
    this.#retryAttempts = 0;
    this.#commitState({
      ...this.#state,
      baseValue: val,
      baseVersion: ver,
      localValue: val,
      isDirty: false,
      deferredCanonical: false,
      inflight: null,
      pendingRemote: null,
      isRetrying: false,
      conflictRebaseCount: 0,
      validationError: null,
      conflict: null,
      error: null,
    });
  }

  #resolveConflictWith(
    targetLocal: TValue,
    remoteValue: TValue,
    remoteVersion: number,
    runValidator: boolean
  ): boolean {
    this.#cancelAllTimers();
    this.#retryAttempts = 0;
    const nextIsDirty = !this.#isEqualFn(targetLocal, remoteValue);
    const validationError =
      runValidator && nextIsDirty && this.#validateFn
        ? this.#validateFn(targetLocal)
        : this.#state.validationError;
    this.#commitState({
      ...this.#state,
      baseValue: remoteValue,
      baseVersion: remoteVersion,
      localValue: targetLocal,
      isDirty: nextIsDirty,
      deferredCanonical: false,
      isRetrying: false,
      conflictRebaseCount: 0,
      validationError,
      conflict: null,
      error: null,
    });
    return nextIsDirty && validationError === null;
  }

  #scheduleDebounce(): void {
    this.#clearTimer("debounce");
    this.#debounceTimer = this.#env.setTimeout(() => {
      this.#debounceTimer = null;
      this.#clearTimer("maxWait");
      this.#callbacks.onRequestSave(this.fieldName);
    }, this.#debounceMs);

    if (this.#maxWaitMs !== undefined && this.#maxWaitTimer === null) {
      this.#maxWaitTimer = this.#env.setTimeout(() => {
        this.#maxWaitTimer = null;
        this.#clearTimer("debounce");
        this.#callbacks.onRequestSave(this.fieldName);
      }, this.#maxWaitMs);
    }
  }

  #clearTimer(kind: "debounce" | "maxWait" | "retry"): void {
    if (kind === "debounce" && this.#debounceTimer !== null) {
      this.#env.clearTimeout(this.#debounceTimer);
      this.#debounceTimer = null;
    } else if (kind === "maxWait" && this.#maxWaitTimer !== null) {
      this.#env.clearTimeout(this.#maxWaitTimer);
      this.#maxWaitTimer = null;
    } else if (kind === "retry" && this.#retryTimer !== null) {
      this.#env.clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
  }

  #cancelAllTimers(): void {
    this.#clearTimer("debounce");
    this.#clearTimer("maxWait");
    this.#clearTimer("retry");
  }

  #commitState(next: FieldMachineState<TValue>): void {
    this.#state = Object.freeze(next);
    this.#callbacks.onStateChanged();
  }

  #reportConflict(conflict: FieldConflict<TValue>): void {
    try {
      this.#callbacks.onConflict?.(conflict as FieldConflict<unknown>);
    } catch {
      // 故障舱隔离：外部遥测回调抛错绝不破坏状态机收敛
    }
  }

  #reportSaveError(error: unknown, attempts: number, willRetry: boolean): void {
    try {
      this.#callbacks.onSaveError?.(error, attempts, willRetry);
    } catch {
      // 故障舱隔离
    }
  }
}
