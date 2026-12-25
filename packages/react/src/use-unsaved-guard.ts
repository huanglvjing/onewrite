import type { PendingFieldEntry } from "@onewrite/reconciler";
import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useOneWriteContext } from "./context.ts";

export interface UseUnsavedGuardOptions {
  readonly prefix?: string;
  readonly blockWindowUnload?: boolean;
}

export interface UseUnsavedGuardResult {
  readonly hasUnsavedChanges: boolean;
  readonly getPendingEntries: () => readonly PendingFieldEntry[];
  readonly clearScope: () => void;
}

export function useUnsavedGuard(options?: UseUnsavedGuardOptions): UseUnsavedGuardResult {
  const { store } = useOneWriteContext();
  const prefix = options?.prefix ?? "";
  const blockWindowUnload = options?.blockWindowUnload ?? false;

  const subscribe = useCallback(
    (listener: () => void): (() => void) => store.subscribeSummary(listener),
    [store]
  );
  const getSnapshot = useCallback(() => store.getSummary(prefix), [store, prefix]);
  const summary = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const hasUnsavedChanges =
    summary.dirtyCount > 0 ||
    summary.inflightCount > 0 ||
    summary.errorCount > 0 ||
    summary.conflictCount > 0;

  useEffect(() => {
    if (!blockWindowUnload || !hasUnsavedChanges || typeof window === "undefined") {
      return;
    }
    const handler = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return (): void => {
      window.removeEventListener("beforeunload", handler);
    };
  }, [blockWindowUnload, hasUnsavedChanges]);

  const getPendingEntries = useCallback(
    (): readonly PendingFieldEntry[] => store.listPendingEntries(prefix),
    [store, prefix]
  );

  const clearScope = useCallback((): void => {
    store.clearScope(prefix);
  }, [store, prefix]);

  return {
    hasUnsavedChanges,
    getPendingEntries,
    clearScope,
  };
}
