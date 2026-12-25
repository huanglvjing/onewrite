import {
  createReconcilerStore,
  createWatermarkTracker,
  type ReconcilerStore,
  type WatermarkTracker,
} from "@onewrite/reconciler";
import {
  createContext,
  createElement,
  useContext,
  useRef,
  type ReactElement,
  type ReactNode,
} from "react";

export interface OneWriteReactContextValue {
  readonly store: ReconcilerStore;
  readonly watermark: WatermarkTracker;
}

export interface OneWriteProviderProps {
  readonly store?: ReconcilerStore;
  readonly watermark?: WatermarkTracker;
  readonly children?: ReactNode;
}

const OneWriteReactContext = createContext<OneWriteReactContextValue | null>(null);

export function OneWriteProvider(props: OneWriteProviderProps): ReactElement {
  const fallbackStoreRef = useRef<ReconcilerStore | null>(null);
  const fallbackWatermarkRef = useRef<WatermarkTracker | null>(null);

  if (!props.store && fallbackStoreRef.current === null) {
    fallbackStoreRef.current = createReconcilerStore();
  }
  if (!props.watermark && fallbackWatermarkRef.current === null) {
    fallbackWatermarkRef.current = createWatermarkTracker();
  }

  const valueRef = useRef<OneWriteReactContextValue | null>(null);
  const resolvedStore = props.store ?? fallbackStoreRef.current!;
  const resolvedWatermark = props.watermark ?? fallbackWatermarkRef.current!;

  if (
    valueRef.current === null ||
    valueRef.current.store !== resolvedStore ||
    valueRef.current.watermark !== resolvedWatermark
  ) {
    valueRef.current = {
      store: resolvedStore,
      watermark: resolvedWatermark,
    };
  }

  return createElement(OneWriteReactContext.Provider, { value: valueRef.current }, props.children);
}

export function useOneWriteContext(): OneWriteReactContextValue {
  const ctx = useContext(OneWriteReactContext);
  if (ctx === null) {
    throw new Error("OneWrite hooks must be used within an <OneWriteProvider>.");
  }
  return ctx;
}
