import type { ReconcilerSummary } from "@onewrite/reconciler";
import { useCallback, useSyncExternalStore } from "react";
import { useOneWriteContext } from "./context.ts";

export function useReconcilerSummary(prefix: string = ""): ReconcilerSummary {
  const { store } = useOneWriteContext();

  const subscribe = useCallback(
    (listener: () => void): (() => void) => store.subscribeSummary(listener),
    [store]
  );

  const getSnapshot = useCallback(
    (): ReconcilerSummary => store.getSummary(prefix),
    [store, prefix]
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
