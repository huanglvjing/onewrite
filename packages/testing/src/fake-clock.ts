import type { RuntimeEnvironment } from "@onewrite/core";

interface ScheduledTask {
  readonly id: number;
  readonly dueAt: number;
  readonly callback: () => void;
}

export interface FakeClock extends RuntimeEnvironment {
  readonly pendingTimerCount: number;
  advanceBy(ms: number): void;
  advanceByAsync(ms: number): Promise<void>;
  runAllTimers(): void;
}

export function createFakeClock(initialMs: number = 0): FakeClock {
  let currentMs = initialMs;
  let nextTimerId = 1;
  let nextUuidSeq = 1;
  const tasks: Map<number, ScheduledTask> = new Map();

  const pickNextDueTask = (targetMs: number): ScheduledTask | undefined => {
    let best: ScheduledTask | undefined;
    for (const task of tasks.values()) {
      if (task.dueAt > targetMs) {
        continue;
      }
      if (
        best === undefined ||
        task.dueAt < best.dueAt ||
        (task.dueAt === best.dueAt && task.id < best.id)
      ) {
        best = task;
      }
    }
    return best;
  };

  return {
    get pendingTimerCount(): number {
      return tasks.size;
    },

    now(): number {
      return currentMs;
    },

    hrNow(): number {
      return currentMs;
    },

    setTimeout(cb: () => void, ms: number): number {
      const id = nextTimerId;
      nextTimerId += 1;
      tasks.set(id, {
        id,
        dueAt: currentMs + Math.max(0, ms),
        callback: cb,
      });
      return id;
    },

    clearTimeout(handle: unknown): void {
      if (typeof handle === "number") {
        tasks.delete(handle);
      }
    },

    queueMicrotask(cb: () => void): void {
      void Promise.resolve().then(cb);
    },

    randomUUID(): string {
      const seq = nextUuidSeq;
      nextUuidSeq += 1;
      return `00000000-0000-4000-8000-${String(seq)}`;
    },

    advanceBy(ms: number): void {
      const targetMs = currentMs + Math.max(0, ms);
      while (true) {
        const next = pickNextDueTask(targetMs);
        if (next === undefined) {
          break;
        }
        tasks.delete(next.id);
        currentMs = next.dueAt;
        next.callback();
      }
      currentMs = targetMs;
    },

    async advanceByAsync(ms: number): Promise<void> {
      const targetMs = currentMs + Math.max(0, ms);
      await Promise.resolve();
      while (true) {
        const next = pickNextDueTask(targetMs);
        if (next === undefined) {
          break;
        }
        tasks.delete(next.id);
        currentMs = next.dueAt;
        next.callback();
        await Promise.resolve();
        await Promise.resolve();
      }
      currentMs = targetMs;
      await Promise.resolve();
    },

    runAllTimers(): void {
      while (true) {
        const earliest = pickNextDueTask(Number.POSITIVE_INFINITY);
        if (earliest === undefined) {
          break;
        }
        tasks.delete(earliest.id);
        currentMs = Math.max(currentMs, earliest.dueAt);
        earliest.callback();
      }
    },
  };
}
