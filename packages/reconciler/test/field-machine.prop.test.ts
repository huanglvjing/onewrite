import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildFieldCompositeKey,
  createReconcilerStore,
  defaultReconcilerEnv,
  resolveReconcilerConfig,
  type FieldRegistrationOptions,
  type ReconcilerEnvironment,
  type SaveFieldParams,
  type SaveFieldResult,
} from "../src/index.ts";

class ManualClockEnv implements ReconcilerEnvironment {
  private currentMs = 1_000;
  private nextId = 1;
  private readonly timers: Map<number, { fireAt: number; cb: () => void }> = new Map();

  readonly now = (): number => this.currentMs;
  readonly setTimeout = (cb: () => void, ms: number): unknown => {
    const id = this.nextId++;
    this.timers.set(id, { fireAt: this.currentMs + ms, cb });
    return id;
  };
  readonly clearTimeout = (handle: unknown): void => {
    if (typeof handle === "number") {
      this.timers.delete(handle);
    }
  };
  readonly randomUUID = (): string => `mut_${String(this.nextId++)}`;

  advanceBy(ms: number): void {
    const target = this.currentMs + ms;
    while (true) {
      let earliestId: number | null = null;
      let earliestTime = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.fireAt <= target && entry.fireAt < earliestTime) {
          earliestTime = entry.fireAt;
          earliestId = id;
        }
      }
      if (earliestId === null) {
        break;
      }
      const task = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.currentMs = task.fireAt;
      task.cb();
    }
    this.currentMs = target;
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve();
  }
}

describe("FieldStateMachine & ReconcilerStore formal E1-E12 transitions", () => {
  it("validates config bounds and defaultReconcilerEnv", () => {
    expect(() => resolveReconcilerConfig({ defaultDebounceMs: -5 })).toThrow(RangeError);
    expect(() => resolveReconcilerConfig({ defaultMaxWaitMs: -1 })).toThrow(RangeError);
    expect(() => resolveReconcilerConfig({ defaultRetryBaseMs: 1000, defaultRetryMaxMs: 200 })).toThrow(RangeError);

    expect(typeof defaultReconcilerEnv.now()).toBe("number");
    expect(typeof defaultReconcilerEnv.randomUUID()).toBe("string");
    const h = defaultReconcilerEnv.setTimeout(() => {}, 10_000);
    defaultReconcilerEnv.clearTimeout(h);
  });

  it("protects dirty drafts and CJK IME composition against background refreshes (#26)", async () => {
    const env = new ManualClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 800 } });
    const saves: SaveFieldParams<string>[] = [];

    const opts: FieldRegistrationOptions<string> = {
      entityKey: "doc:1",
      fieldName: "note",
      serverValue: "初始文本",
      serverVersion: 1,
      onSave: async (p) => {
        saves.push(p);
        return { newVersion: p.expectedVersion + 1 };
      },
    };
    const key = buildFieldCompositeKey("doc:1", "note");
    const unsub = store.subscribeField(key, () => {});

    store.focusField(opts);
    store.compositionStartField(opts);
    store.editField(opts, "初始文本zhongwen");

    // 5 background refreshes during IME composition must neither overwrite localValue nor fire onSave
    for (let v = 2; v <= 6; v++) {
      store.syncServerSnapshot({ ...opts, serverValue: `后台刷新_${String(v)}`, serverVersion: v });
      env.advanceBy(1_000);
      await flushMicrotasks();
    }

    expect(saves).toHaveLength(0);
    expect(store.getFieldSnapshot<string>(key)?.localValue).toBe("初始文本zhongwen");
    expect(store.getFieldSnapshot<string>(key)?.conflict).not.toBeNull();

    // Resolve conflict with rebase-on-edit option and finish IME composition
    const rebaseOpts: FieldRegistrationOptions<string> = {
      ...opts,
      conflictStrategy: "rebase-on-edit",
    };
    store.compositionEndField(rebaseOpts, "初始文本中文完成");
    expect(store.getFieldSnapshot<string>(key)?.conflict).toBeNull();

    env.advanceBy(800);
    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(saves[0]?.value).toBe("初始文本中文完成");
    expect(saves[0]?.expectedVersion).toBe(6);

    store.blurField(rebaseOpts);
    unsub();
    expect(store.activeMachineCount).toBe(0);
  });

  it("handles deferredCanonical while focused so server trim() neither jumps cursor nor loops Cmd+S (#28)", async () => {
    const env = new ManualClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 300 } });
    let saveCalls = 0;

    const opts: FieldRegistrationOptions<string> = {
      entityKey: "doc:2",
      fieldName: "title",
      serverValue: "hello",
      serverVersion: 1,
      onSave: async (p) => {
        saveCalls += 1;
        return { newVersion: p.expectedVersion + 1, savedValue: p.value.trim() };
      },
    };
    const key = buildFieldCompositeKey("doc:2", "title");
    const unsub = store.subscribeField(key, () => {});

    store.focusField(opts);
    store.editField(opts, "hello   ");
    expect(store.getSummary().dirtyCount).toBe(1);

    env.advanceBy(300);
    await flushMicrotasks();
    expect(saveCalls).toBe(1);

    const focusedSnap = store.getFieldSnapshot<string>(key)!;
    expect(focusedSnap.localValue).toBe("hello   "); // Cursor preserved while focused!
    expect(focusedSnap.baseValue).toBe("hello");
    expect(focusedSnap.deferredCanonical).toBe(true);
    expect(focusedSnap.isDirty).toBe(false);
    expect(store.getSummary().dirtyCount).toBe(0);

    // Pressing Cmd+S (flushField) while deferredCanonical must be a no-op
    await store.flushField(opts);
    expect(saveCalls).toBe(1);

    // Receiving repeated v2 server poll with "hello" while focused keeps localValue untouched
    store.syncServerSnapshot({ ...opts, serverValue: "hello", serverVersion: 2 });
    expect(store.getFieldSnapshot<string>(key)?.localValue).toBe("hello   ");

    // On blur, localValue smoothly aligns to canonical "hello" and machine GCs!
    store.blurField({ ...opts, serverValue: "hello", serverVersion: 2 });
    expect(store.activeMachineCount).toBe(0);
    unsub();
  });

  it("enforces monotonic pendingRemote (v3 not overwritten by stale v2) and broadcast-before-receipt (#29)", async () => {
    const env = new ManualClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 100 } });
    let resolveSave!: (r: SaveFieldResult<string>) => void;

    const opts: FieldRegistrationOptions<string> = {
      entityKey: "doc:3",
      serverValue: "v1",
      serverVersion: 1,
      onSave: () =>
        new Promise<SaveFieldResult<string>>((res) => {
          resolveSave = res;
        }),
    };
    const key = buildFieldCompositeKey("doc:3");
    const unsub = store.subscribeField(key, () => {});

    store.editField(opts, "v2_raw ");
    env.advanceBy(100);
    await flushMicrotasks();

    // Broadcast for our own v2 normalized value arrives BEFORE RPC receipt, followed by v3 push, then out-of-order stale v2 poll!
    store.syncServerSnapshot({ ...opts, serverValue: "v2_raw", serverVersion: 2 });
    store.syncServerSnapshot({ ...opts, serverValue: "v3_remote", serverVersion: 3 });
    store.syncServerSnapshot({ ...opts, serverValue: "v2_stale_poll", serverVersion: 2 });

    expect(store.getFieldSnapshot<string>(key)?.pendingRemote).toEqual({
      value: "v3_remote",
      version: 3,
    });

    resolveSave({ newVersion: 2, savedValue: "v2_raw" });
    await flushMicrotasks();

    // Should have replayed v3_remote cleanly (not regressed to v2_stale_poll!)
    expect(store.getFieldSnapshot<string>(key)).toBeNull();
    unsub();
  });

  it("skips retries for deterministic 403 errors and cancels pending 503 backoff timer on new edit (#30)", async () => {
    const env = new ManualClockEnv();
    const store = createReconcilerStore({
      env,
      config: { defaultDebounceMs: 100, defaultRetryBaseMs: 500, defaultMaxRetries: 3 },
    });
    let attempts = 0;
    let mode: "forbidden" | "transient" | "ok" = "forbidden";

    const opts: FieldRegistrationOptions<string> = {
      entityKey: "doc:4",
      serverValue: "init",
      serverVersion: 1,
      onSave: async (p) => {
        attempts += 1;
        if (mode === "forbidden") {
          throw { code: "FORBIDDEN", message: "Denied" };
        }
        if (mode === "transient") {
          throw new Error("503 Service Unavailable");
        }
        return { newVersion: p.expectedVersion + 1 };
      },
    };
    const key = buildFieldCompositeKey("doc:4");
    const unsub = store.subscribeField(key, () => {});

    store.editField(opts, "try1");
    env.advanceBy(100);
    await flushMicrotasks();
    expect(attempts).toBe(1);
    expect(store.getFieldSnapshot<string>(key)?.error?.attempts).toBe(1);

    // Advance 5 seconds: deterministic FORBIDDEN must never auto-retry
    env.advanceBy(5_000);
    await flushMicrotasks();
    expect(attempts).toBe(1);

    // Now test transient 503 backoff cancelled by user typing at 200ms into 500ms backoff
    mode = "transient";
    store.editField(opts, "try2");
    env.advanceBy(100);
    await flushMicrotasks();
    expect(attempts).toBe(2);
    expect(store.getFieldSnapshot<string>(key)?.isRetrying).toBe(true);
    expect(store.getSummary().inflightCount).toBe(1); // Retrying counts as inflight to prevent badge flicker

    env.advanceBy(200);
    mode = "ok";
    store.editField(opts, "try3_latest");
    expect(store.getFieldSnapshot<string>(key)?.isRetrying).toBe(false);

    // Old 500ms retry timer at +300ms must NOT fire; new 100ms debounce fires cleanly
    env.advanceBy(100);
    await flushMicrotasks();
    expect(attempts).toBe(3);
    store.syncServerSnapshot({ ...opts, serverValue: "try3_latest", serverVersion: 2 });
    expect(store.activeMachineCount).toBe(0);
    unsub();

    // Plain HTTP 409 / 403 WITHOUT `code` field also skip retries immediately (L2 protocol / P2-4), while 429 retries!
    let httpAttempts = 0;
    let httpStatusToThrow = 409;
    const httpOpts: FieldRegistrationOptions<string> = {
      entityKey: "doc:http_status",
      serverValue: "base",
      serverVersion: 1,
      onSave: async () => {
        httpAttempts += 1;
        throw { status: httpStatusToThrow, message: `HTTP ${String(httpStatusToThrow)}` };
      },
    };
    const httpKey = buildFieldCompositeKey("doc:http_status");
    const unsubHttp = store.subscribeField(httpKey, () => {});

    store.editField(httpOpts, "edit_409");
    env.advanceBy(100);
    await flushMicrotasks();
    expect(httpAttempts).toBe(1);
    expect(store.getFieldSnapshot<string>(httpKey)?.isRetrying).toBe(false);
    expect(store.getFieldSnapshot<string>(httpKey)?.error?.attempts).toBe(1);
    env.advanceBy(5_000);
    await flushMicrotasks();
    expect(httpAttempts).toBe(1); // 0 retries on plain HTTP 409!

    httpStatusToThrow = 429; // Too Many Requests IS retryable
    store.editField(httpOpts, "edit_429");
    env.advanceBy(100);
    await flushMicrotasks();
    expect(httpAttempts).toBe(2);
    expect(store.getFieldSnapshot<string>(httpKey)?.isRetrying).toBe(true);
    store.clearScope("doc:http_status");
    unsubHttp();
  });

  it("fast-forwards baseVersion silently when sibling column updates row version while dirty field baseValue is unchanged (#23)", async () => {
    const env = new ManualClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 400 } });
    const saves: SaveFieldParams<string>[] = [];

    const noteOpts: FieldRegistrationOptions<string> = {
      entityKey: "row:23",
      fieldName: "note",
      serverValue: "original_note",
      serverVersion: 5,
      onSave: async (p) => {
        saves.push(p);
        return { newVersion: p.expectedVersion + 1 };
      },
    };
    const key = buildFieldCompositeKey("row:23", "note");
    const unsub = store.subscribeField(key, () => {});

    // User edits note locally (dirty, baseVersion = 5, debounce pending)
    store.editField(noteOpts, "user_draft_note");
    expect(store.getFieldSnapshot<string>(key)?.baseVersion).toBe(5);

    // Background AI modifies sibling column `priority` -> row version jumps to 6, `note` value is still "original_note"
    store.syncServerSnapshot({
      ...noteOpts,
      serverValue: "original_note",
      serverVersion: 6,
    });

    const afterFastForward = store.getFieldSnapshot<string>(key)!;
    expect(afterFastForward.baseVersion).toBe(6);
    expect(afterFastForward.localValue).toBe("user_draft_note");
    expect(afterFastForward.conflict).toBeNull();

    // Debounce fires -> sends expectedVersion: 6 cleanly without false conflict!
    env.advanceBy(400);
    await flushMicrotasks();
    expect(saves).toHaveLength(1);
    expect(saves[0]?.expectedVersion).toBe(6);
    expect(saves[0]?.value).toBe("user_draft_note");
    unsub();
  });

  it("supports maxWaitMs, validation blocking, flushOnBlur, and all 3 conflict resolution actions (#25)", async () => {
    const env = new ManualClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 400 } });
    const savedValues: string[] = [];

    const opts: FieldRegistrationOptions<string> = {
      entityKey: "doc:5",
      serverValue: "abc",
      serverVersion: 1,
      maxWaitMs: 600,
      flushOnBlur: true,
      validate: (v) => (v.length < 2 ? "too short" : null),
      onSave: async (p) => {
        savedValues.push(p.value);
        return { newVersion: p.expectedVersion + 1 };
      },
    };
    const key = buildFieldCompositeKey("doc:5");
    const unsub = store.subscribeField(key, () => {});

    // Validation blocks save
    store.editField(opts, "a");
    expect(store.getFieldSnapshot<string>(key)?.validationError).toBe("too short");
    env.advanceBy(1_000);
    await flushMicrotasks();
    expect(savedValues).toHaveLength(0);

    // Continuous typing every 250ms triggers maxWaitMs at 600ms
    store.editField(opts, "ab");
    env.advanceBy(250);
    store.editField(opts, "abc_1");
    env.advanceBy(250);
    store.editField(opts, "abc_2");
    env.advanceBy(100);
    await flushMicrotasks();
    expect(savedValues).toEqual(["abc_2"]);

    // Trigger conflict and verify acceptRemote, forceOverwrite, resolveConflict
    store.editField(opts, "local_draft");
    store.syncServerSnapshot({ ...opts, serverValue: "remote_v3", serverVersion: 3 });
    expect(store.getFieldSnapshot<string>(key)?.conflict?.remoteValue).toBe("remote_v3");

    store.acceptRemoteField(opts);
    expect(store.activeMachineCount).toBe(0);

    // Conflict -> forceOverwrite
    const optsV3 = { ...opts, serverValue: "remote_v3", serverVersion: 3 };
    store.editField(optsV3, "my_overwrite");
    store.syncServerSnapshot({ ...optsV3, serverValue: "remote_v4", serverVersion: 4 });
    await store.forceOverwriteField(optsV3);
    expect(savedValues.at(-1)).toBe("my_overwrite");

    // Conflict -> resolveConflict + flushOnBlur
    const optsV5 = { ...opts, serverValue: "my_overwrite", serverVersion: 5 };
    store.focusField(optsV5);
    store.editField(optsV5, "draft_v5");
    store.syncServerSnapshot({ ...optsV5, serverValue: "remote_v6", serverVersion: 6 });
    await store.resolveConflictField(optsV5, "merged_v7");
    expect(savedValues.at(-1)).toBe("merged_v7");

    store.editField({ ...opts, serverValue: "merged_v7", serverVersion: 7 }, "blur_save");
    store.blurField({ ...opts, serverValue: "merged_v7", serverVersion: 7 });
    await flushMicrotasks();
    expect(savedValues.at(-1)).toBe("blur_save");

    unsub();
  });

  it("satisfies randomized property invariants across interleaved edits, focus/blur, IME, and server snapshots", async () => {
    type Cmd =
      | { kind: "focus" }
      | { kind: "blur" }
      | { kind: "imeStart" }
      | { kind: "imeEnd"; text: string }
      | { kind: "edit"; text: string }
      | { kind: "tick"; ms: number }
      | { kind: "remote"; text: string; verDelta: number }
      | { kind: "flush" };

    const cmdArb: fc.Arbitrary<Cmd> = fc.oneof(
      fc.constant({ kind: "focus" as const }),
      fc.constant({ kind: "blur" as const }),
      fc.constant({ kind: "imeStart" as const }),
      fc.record({ kind: fc.constant("imeEnd" as const), text: fc.string({ maxLength: 8 }) }),
      fc.record({ kind: fc.constant("edit" as const), text: fc.string({ maxLength: 8 }) }),
      fc.record({ kind: fc.constant("tick" as const), ms: fc.integer({ min: 50, max: 500 }) }),
      fc.record({
        kind: fc.constant("remote" as const),
        text: fc.string({ maxLength: 8 }),
        verDelta: fc.integer({ min: -1, max: 2 }),
      }),
      fc.constant({ kind: "flush" as const })
    );

    await fc.assert(
      fc.asyncProperty(fc.array(cmdArb, { minLength: 5, maxLength: 30 }), async (cmds) => {
        const env = new ManualClockEnv();
        const store = createReconcilerStore({
          env,
          config: { defaultDebounceMs: 200, defaultConflictStrategy: "rebase-on-edit" },
        });
        let serverVer = 1;
        let serverVal = "init";

        const makeOpts = (): FieldRegistrationOptions<string> => ({
          entityKey: "prop:1",
          serverValue: serverVal,
          serverVersion: serverVer,
          onSave: async (p) => {
            serverVer = Math.max(serverVer, p.expectedVersion) + 1;
            serverVal = p.value.trim();
            return { newVersion: serverVer, savedValue: serverVal };
          },
        });
        const key = buildFieldCompositeKey("prop:1");

        for (const cmd of cmds) {
          const opts = makeOpts();
          switch (cmd.kind) {
            case "focus":
              store.focusField(opts);
              break;
            case "blur":
              store.blurField(opts);
              break;
            case "imeStart":
              store.compositionStartField(opts);
              break;
            case "imeEnd":
              store.compositionEndField(opts, cmd.text);
              break;
            case "edit":
              store.editField(opts, cmd.text);
              break;
            case "tick":
              env.advanceBy(cmd.ms);
              await flushMicrotasks();
              break;
            case "remote": {
              const nextVer = Math.max(1, serverVer + cmd.verDelta);
              if (nextVer > serverVer) {
                serverVer = nextVer;
                serverVal = cmd.text;
              }
              store.syncServerSnapshot({ ...opts, serverValue: cmd.text, serverVersion: nextVer });
              break;
            }
            case "flush":
              await store.flushField(opts);
              break;
          }

          const snap = store.getFieldSnapshot<string>(key);
          if (snap !== null) {
            if (snap.deferredCanonical) {
              expect(snap.isDirty).toBe(false);
              expect(snap.isFocused).toBe(true);
            }
            if (snap.isComposing) {
              expect(snap.isRetrying).toBe(false);
            }
          }
        }
      }),
      { numRuns: 100 }
    );
  });
});
