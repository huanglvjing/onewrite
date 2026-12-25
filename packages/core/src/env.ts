import type { RuntimeEnvironment } from "./types.ts";

export const defaultCoreEnv: RuntimeEnvironment = {
  now: (): number => Date.now(),
  hrNow: (): number => globalThis.performance.now(),
  setTimeout: (cb: () => void, ms: number): unknown => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle: unknown): void => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
  queueMicrotask: (cb: () => void): void => {
    globalThis.queueMicrotask(cb);
  },
  randomUUID: (): string => globalThis.crypto.randomUUID(),
};
