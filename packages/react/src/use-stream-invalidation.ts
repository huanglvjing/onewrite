import type {
  ReadEnvelope,
  ResourceChangeWire,
  StreamInvalidationEvent,
  WatermarkTracker,
} from "@onewrite/reconciler";
import { useEffect, useRef } from "react";
import { useOneWriteContext } from "./context.ts";

export interface StreamInvalidationCallbacks {
  readonly onResourceChanges: (changes: readonly ResourceChangeWire[]) => void;
  readonly onFullResync: () => void;
}

export function useStreamInvalidation(callbacks: StreamInvalidationCallbacks): void {
  const { watermark } = useOneWriteContext();
  const callbacksRef = useRef<StreamInvalidationCallbacks>(callbacks);
  callbacksRef.current = callbacks;

  useEffect(() => {
    return watermark.subscribeInvalidations((event: StreamInvalidationEvent) => {
      if (event.type === "resync") {
        callbacksRef.current.onFullResync();
      } else if (event.changes.length > 0) {
        callbacksRef.current.onResourceChanges(event.changes);
      }
    });
  }, [watermark]);
}

export interface WatermarkedQueryOptions<TData> {
  readonly watermark: WatermarkTracker;
  readonly queryKey: string;
  readonly watchedResources: readonly string[];
  readonly fetchEnvelope: () => Promise<ReadEnvelope<TData>>;
  readonly onBackgroundRefetchNeeded?: () => void;
}

/**
 * 包装异步查询函数（如 TanStack Query queryFn）：
 * 首屏冷缓存必返回合法数据（绝不返 undefined），晚到慢读静默返回当前已渲染快照而不抛异常触发 isError。
 */
export function createWatermarkedQueryFn<TData>(
  options: WatermarkedQueryOptions<TData>
): () => Promise<TData> {
  return async (): Promise<TData> => {
    const envelope = await options.fetchEnvelope();
    const outcome = options.watermark.reconcileRead(
      options.queryKey,
      options.watchedResources,
      envelope
    );
    if (outcome.needsBackgroundRefetch) {
      options.onBackgroundRefetchNeeded?.();
    }
    return outcome.data;
  };
}
