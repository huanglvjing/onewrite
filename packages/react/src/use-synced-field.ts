import {
  buildFieldCompositeKey,
  DEFAULT_FIELD_NAME,
  type ConflictStrategy,
  type FieldConflict,
  type FieldErrorInfo,
  type FieldRegistrationOptions,
  type SaveEntityPatchFn,
  type SaveFieldFn,
} from "@onewrite/reconciler";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ChangeEvent,
  type CompositionEvent,
  type FocusEvent,
} from "react";
import { useOneWriteContext } from "./context.ts";

export interface UseSyncedFieldOptions<TValue> {
  readonly entityKey: string;
  readonly fieldName?: string;
  readonly serverValue: TValue;
  readonly serverVersion: number;
  readonly onSave: SaveFieldFn<TValue>;
  readonly onSaveEntityPatch?: SaveEntityPatchFn;
  readonly isEqual?: (a: TValue, b: TValue) => boolean;
  readonly validate?: (value: TValue) => string | null;
  readonly debounceMs?: number;
  readonly maxWaitMs?: number;
  readonly flushOnBlur?: boolean;
  readonly conflictStrategy?: ConflictStrategy;
  readonly isRetryableError?: (error: unknown) => boolean;
}

export interface NativeTextControlProps {
  readonly value: string;
  readonly onChange: (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onCompositionStart: (e: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onCompositionEnd: (e: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onFocus: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  readonly onBlur: (e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
}

export interface UseSyncedFieldResult<TValue> {
  readonly value: TValue;
  readonly isDirty: boolean;
  readonly isSaving: boolean;
  readonly validationError: string | null;
  readonly conflict: FieldConflict<TValue> | null;
  readonly error: FieldErrorInfo | null;
  readonly inputProps: TValue extends string ? NativeTextControlProps : undefined;
  readonly setValue: (nextValue: TValue) => void;
  readonly flush: () => Promise<void>;
  readonly acceptRemote: () => void;
  readonly forceOverwrite: () => Promise<void>;
  readonly resolveConflict: (mergedValue: TValue) => Promise<void>;
}

export function useSyncedField<TValue>(
  options: UseSyncedFieldOptions<TValue>
): UseSyncedFieldResult<TValue> {
  const { store } = useOneWriteContext();
  const fieldName = options.fieldName ?? DEFAULT_FIELD_NAME;
  const compositeKey = buildFieldCompositeKey(options.entityKey, fieldName);

  const optionsRef = useRef<FieldRegistrationOptions<TValue>>(options);
  optionsRef.current = options;

  const subscribe = useCallback(
    (listener: () => void): (() => void) => store.subscribeField(compositeKey, listener),
    [store, compositeKey]
  );

  const getSnapshot = useCallback(
    () => store.getFieldSnapshot<TValue>(compositeKey),
    [store, compositeKey]
  );

  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const hasActiveMachine = snapshot !== null;

  const committedOptionsRef = useRef<FieldRegistrationOptions<TValue>>(options);

  useEffect(() => {
    committedOptionsRef.current = options;
  });

  useEffect(() => {
    if (!hasActiveMachine) {
      return;
    }
    store.syncServerSnapshot(optionsRef.current);
  }, [store, compositeKey, hasActiveMachine, options.serverValue, options.serverVersion]);

  useEffect(() => {
    return () => {
      const currentSnap = store.getFieldSnapshot(compositeKey);
      if (
        currentSnap !== null &&
        (currentSnap.isFocused || currentSnap.deferredCanonical || currentSnap.isComposing)
      ) {
        store.detachFieldView(committedOptionsRef.current);
      }
    };
  }, [store, compositeKey]);

  const setValue = useCallback(
    (nextValue: TValue): void => {
      store.editField(optionsRef.current, nextValue);
    },
    [store]
  );

  const flush = useCallback(
    (): Promise<void> => store.flushField(optionsRef.current),
    [store]
  );

  const acceptRemote = useCallback((): void => {
    store.acceptRemoteField(optionsRef.current);
  }, [store]);

  const forceOverwrite = useCallback(
    (): Promise<void> => store.forceOverwriteField(optionsRef.current),
    [store]
  );

  const resolveConflict = useCallback(
    (mergedValue: TValue): Promise<void> =>
      store.resolveConflictField(optionsRef.current, mergedValue),
    [store]
  );

  // Render-phase pure projection: if clean & idle and newer serverVersion arrived via props, display serverValue immediately (zero 1-frame flash)
  const shouldProjectPropValue =
    snapshot === null ||
    (!snapshot.isDirty &&
      !snapshot.deferredCanonical &&
      !snapshot.isComposing &&
      snapshot.inflight === null &&
      snapshot.conflict === null &&
      options.serverVersion > snapshot.baseVersion);

  const displayedValue = shouldProjectPropValue ? options.serverValue : snapshot.localValue;

  const handleDomChange = useCallback(
    (e: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      store.editField(optionsRef.current, e.currentTarget.value as unknown as TValue);
    },
    [store]
  );

  const handleCompositionStart = useCallback(
    (_e: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      store.compositionStartField(optionsRef.current);
    },
    [store]
  );

  const handleCompositionEnd = useCallback(
    (e: CompositionEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      store.compositionEndField(optionsRef.current, e.currentTarget.value as unknown as TValue);
    },
    [store]
  );

  const handleFocus = useCallback(
    (_e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      store.focusField(optionsRef.current);
    },
    [store]
  );

  const handleBlur = useCallback(
    (_e: FocusEvent<HTMLInputElement | HTMLTextAreaElement>): void => {
      store.blurField(optionsRef.current);
    },
    [store]
  );

  const inputProps = useMemo(() => {
    if (typeof displayedValue !== "string") {
      return undefined;
    }
    const props: NativeTextControlProps = {
      value: displayedValue,
      onChange: handleDomChange,
      onCompositionStart: handleCompositionStart,
      onCompositionEnd: handleCompositionEnd,
      onFocus: handleFocus,
      onBlur: handleBlur,
    };
    return props;
  }, [
    displayedValue,
    handleDomChange,
    handleCompositionStart,
    handleCompositionEnd,
    handleFocus,
    handleBlur,
  ]) as TValue extends string ? NativeTextControlProps : undefined;

  return {
    value: displayedValue,
    isDirty: snapshot ? snapshot.isDirty : false,
    isSaving: snapshot ? snapshot.inflight !== null || snapshot.isRetrying : false,
    validationError: snapshot ? snapshot.validationError : null,
    conflict: snapshot ? snapshot.conflict : null,
    error: snapshot ? snapshot.error : null,
    inputProps,
    setValue,
    flush,
    acceptRemote,
    forceOverwrite,
    resolveConflict,
  };
}
