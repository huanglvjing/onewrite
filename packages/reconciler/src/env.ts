import type { ReconcilerEnvironment } from "./types.ts";

export const defaultReconcilerEnv: ReconcilerEnvironment = {
  now: (): number => Date.now(),
  setTimeout: (cb: () => void, ms: number): unknown => globalThis.setTimeout(cb, ms),
  clearTimeout: (handle: unknown): void => {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
  randomUUID: (): string => globalThis.crypto.randomUUID(),
};
