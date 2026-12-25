import { describe, expect, it } from "vitest";
import {
  createWatermarkTracker,
  type ReconcilerEnvironment,
  type StreamInvalidationEvent,
} from "../src/index.ts";

class FakeWatermarkEnv implements ReconcilerEnvironment {
  private ms = 0;
  private id = 1;
  private readonly timers: Map<number, { at: number; fn: () => void }> = new Map();

  readonly now = (): number => this.ms;
  readonly setTimeout = (fn: () => void, delay: number): unknown => {
    const k = this.id++;
    this.timers.set(k, { at: this.ms + delay, fn });
    return k;
  };
  readonly clearTimeout = (h: unknown): void => {
    if (typeof h === "number") {
      this.timers.delete(h);
    }
  };
  readonly randomUUID = (): string => `u_${String(this.id++)}`;

  advance(delta: number): void {
    const target = this.ms + delta;
    for (const [k, t] of [...this.timers.entries()]) {
      if (t.at <= target) {
        this.timers.delete(k);
        this.ms = t.at;
        t.fn();
      }
    }
    this.ms = target;
  }
}

describe("WatermarkTracker monotonic cachedSeq anti-rollback & waitForSeq", () => {
  it("always returns data on cold-cache initial load even when already behind latest invalidation (#34)", () => {
    const tracker = createWatermarkTracker();
    tracker.applyStreamPacket({
      epoch: "ep1",
      fromSeq: 11,
      toSeq: 11,
      changes: [{ resource: "doc", kind: "exact", keys: ["t1:d1"] }],
    });

    // Cold cache query sampled at seq=10 arrives after seq=11 invalidation
    const res = tracker.reconcileRead("docs:list", ["doc"], {
      epoch: "ep1",
      seq: 10,
      data: ["initial_doc"],
    });

    expect(res.accepted).toBe(true);
    expect(res.data).toEqual(["initial_doc"]);
    expect(res.needsBackgroundRefetch).toBe(true);
  });

  it("advances monotonically under continuous hot writes without livelock starvation and blocks stale regressions (#35)", () => {
    const tracker = createWatermarkTracker();
    // Simulate rapid hot writes advancing invalidation watermark up to seq=30
    tracker.applyStreamPacket({
      epoch: "ep1",
      fromSeq: 1,
      toSeq: 30,
      changes: [{ resource: "task", kind: "wildcard", scopes: ["proj1"] }],
    });

    const r11 = tracker.reconcileRead("tasks", ["task"], {
      epoch: "ep1",
      seq: 11,
      data: "snapshot_11",
    });
    expect(r11.accepted).toBe(true);
    expect(r11.data).toBe("snapshot_11");

    const r15 = tracker.reconcileRead("tasks", ["task"], {
      epoch: "ep1",
      seq: 15,
      data: "snapshot_15",
    });
    expect(r15.accepted).toBe(true);
    expect(r15.data).toBe("snapshot_15");

    // Out-of-order slow read from seq=12 arrives AFTER seq=15 is already painted -> rejected!
    const r12Stale = tracker.reconcileRead("tasks", ["task"], {
      epoch: "ep1",
      seq: 12,
      data: "stale_snapshot_12",
    });
    expect(r12Stale.accepted).toBe(false);
    expect(r12Stale.data).toBe("snapshot_15");
    expect(r12Stale.seq).toBe(15);
  });

  it("detects stream gaps, handles epoch resets (#21), and resolves/times out waitForSeq (#37)", async () => {
    const env = new FakeWatermarkEnv();
    const gaps: Array<{ epoch: string; lastSeq: number }> = [];
    const events: StreamInvalidationEvent[] = [];

    const tracker = createWatermarkTracker({
      env,
      onGapDetected: (epoch, lastSeq) => gaps.push({ epoch, lastSeq }),
    });
    const unsub = tracker.subscribeInvalidations((e) => events.push(e));

    tracker.applyStreamPacket({
      epoch: "epA",
      fromSeq: 1,
      toSeq: 2,
      changes: [],
    });
    // Old duplicate packet ignored
    tracker.applyStreamPacket({
      epoch: "epA",
      fromSeq: 1,
      toSeq: 1,
      changes: [],
    });
    // Gap from 2 -> 5
    tracker.applyStreamPacket({
      epoch: "epA",
      fromSeq: 5,
      toSeq: 6,
      changes: [{ resource: "folder", kind: "exact", keys: ["f1"] }],
    });
    expect(gaps).toEqual([{ epoch: "epA", lastSeq: 2 }]);
    expect(tracker.getCursor()).toEqual({ epoch: "epA", seq: 6 });

    // Immediate waitForSeq when already satisfied
    await expect(tracker.waitForSeq(6)).resolves.toBeUndefined();

    // Async waitForSeq resolved by incoming packet
    const wait10 = tracker.waitForSeq(10, 1_000);
    tracker.applyStreamPacket({
      epoch: "epA",
      fromSeq: 7,
      toSeq: 10,
      changes: [],
    });
    await expect(wait10).resolves.toBeUndefined();

    // Timeout rejection
    const wait99 = tracker.waitForSeq(99, 500);
    env.advance(600);
    await expect(wait99).rejects.toThrow(/Timed out waiting for seq 99/);

    // Epoch reset via packet and via reconcileRead and triggerFullResync
    tracker.applyStreamPacket({
      epoch: "epB",
      fromSeq: 1,
      toSeq: 1,
      changes: [],
    });
    expect(events.at(-1)?.type).toBe("resync");
    expect(tracker.getCursor()).toEqual({ epoch: "epB", seq: 1 });

    const readReset = tracker.reconcileRead("q1", ["folder"], {
      epoch: "epC",
      seq: 2,
      data: "fresh",
    });
    expect(readReset.epochReset).toBe(true);

    tracker.triggerFullResync("epD", 1);
    expect(tracker.getCursor()).toEqual({ epoch: "epD", seq: 1 });

    // Fresh tracker initialized directly via reconcileRead (before any stream packet)
    const freshTracker = createWatermarkTracker();
    const firstRead = freshTracker.reconcileRead("q0", ["folder"], {
      epoch: "ep_init",
      seq: 7,
      data: "init_data",
    });
    expect(firstRead.accepted).toBe(true);
    expect(freshTracker.getCursor()).toEqual({ epoch: "ep_init", seq: 7 });

    unsub();
  });
});
