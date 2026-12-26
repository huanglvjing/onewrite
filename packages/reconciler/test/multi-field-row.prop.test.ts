import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  buildFieldCompositeKey,
  createReconcilerStore,
  type FieldRegistrationOptions,
  type ReconcilerEnvironment,
} from "../src/index.ts";

class SimpleClockEnv implements ReconcilerEnvironment {
  private nowMs = 0;
  private seq = 1;
  private readonly tasks: Map<number, { at: number; fn: () => void }> = new Map();

  readonly now = (): number => this.nowMs;
  readonly setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.seq++;
    this.tasks.set(id, { at: this.nowMs + ms, fn });
    return id;
  };
  readonly clearTimeout = (h: unknown): void => {
    if (typeof h === "number") {
      this.tasks.delete(h);
    }
  };
  readonly randomUUID = (): string => `id_${String(this.seq++)}`;

  advance(ms: number): void {
    const end = this.nowMs + ms;
    while (true) {
      let pickId: number | null = null;
      let pickAt = Infinity;
      for (const [id, t] of this.tasks) {
        if (t.at <= end && t.at < pickAt) {
          pickAt = t.at;
          pickId = id;
        }
      }
      if (pickId === null) {
        break;
      }
      const task = this.tasks.get(pickId)!;
      this.tasks.delete(pickId);
      this.nowMs = task.at;
      task.fn();
    }
    this.nowMs = end;
  }
}

async function settleAsync(): Promise<void> {
  for (let i = 0; i < 32; i++) {
    await Promise.resolve();
  }
}

describe("EntityCoordinator multi-field row serialization & flyweight scaling", () => {
  it("serializes multi-field edits on the same row without self-conflict (#22)", async () => {
    const env = new SimpleClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 200 } });

    const serverRow = {
      version: 5,
      title: "Old Title",
      note: "Old Note",
      owner: "Alice",
    };
    const saveLog: Array<{ field: string; expectedVersion: number; newVersion: number }> = [];

    const makeColOpts = (
      field: "title" | "note" | "owner"
    ): FieldRegistrationOptions<string> => ({
      entityKey: "row:101",
      fieldName: field,
      serverValue: serverRow[field],
      serverVersion: serverRow.version,
      onSave: async (p) => {
        if (p.expectedVersion !== serverRow.version) {
          throw {
            code: "REVISION_CONFLICT",
            remoteVersion: serverRow.version,
            remoteValue: serverRow[field],
          };
        }
        serverRow[field] = p.value;
        serverRow.version += 1;
        saveLog.push({
          field,
          expectedVersion: p.expectedVersion,
          newVersion: serverRow.version,
        });
        return { newVersion: serverRow.version };
      },
    });

    // User rapidly edits 3 columns on the SAME row while row is still at version 5
    store.editField(makeColOpts("title"), "New Title");
    store.editField(makeColOpts("note"), "New Note");
    store.editField(makeColOpts("owner"), "Bob");

    env.advance(200);
    await settleAsync();

    expect(saveLog).toEqual([
      { field: "title", expectedVersion: 5, newVersion: 6 },
      { field: "note", expectedVersion: 6, newVersion: 7 },
      { field: "owner", expectedVersion: 7, newVersion: 8 },
    ]);
    expect(serverRow).toEqual({
      version: 8,
      title: "New Title",
      note: "New Note",
      owner: "Bob",
    });
  });

  it("fast-forwards baseVersion on E1 sibling snapshot (#23) and auto-rebases E7 sibling conflicts up to limit (#24)", async () => {
    const env = new SimpleClockEnv();
    const store = createReconcilerStore({
      env,
      config: { defaultDebounceMs: 150, defaultMaxConflictRebases: 3 },
    });

    let serverVer = 5;
    let serverNote = "base_note";
    let conflictCountToSimulate = 0;

    const makeNoteOpts = (): FieldRegistrationOptions<string> => ({
      entityKey: "row:202",
      fieldName: "note",
      serverValue: serverNote,
      serverVersion: serverVer,
      onSave: async (p) => {
        if (conflictCountToSimulate > 0) {
          conflictCountToSimulate -= 1;
          serverVer += 1;
          // Another actor modified sibling column 'priority', so remoteValue for 'note' is still serverNote!
          throw {
            code: "REVISION_CONFLICT",
            remoteVersion: serverVer,
            remoteValue: serverNote,
          };
        }
        expect(p.expectedVersion).toBe(serverVer);
        serverNote = p.value;
        serverVer += 1;
        return { newVersion: serverVer };
      },
    });
    const noteKey = buildFieldCompositeKey("row:202", "note");
    const unsub = store.subscribeField(noteKey, () => {});

    // 1. User starts editing note at v5; AI updates sibling column pushing v6 where note is still "base_note"
    store.editField(makeNoteOpts(), "user_typing");
    serverVer = 6;
    store.syncServerSnapshot({
      ...makeNoteOpts(),
      serverValue: "base_note",
      serverVersion: 6,
    });
    expect(store.getFieldSnapshot<string>(noteKey)?.baseVersion).toBe(6);
    expect(store.getFieldSnapshot<string>(noteKey)?.conflict).toBeNull();

    // 2. When save fires, simulate 2 more in-flight sibling-column bumps -> transparent auto-rebase succeeds!
    conflictCountToSimulate = 2;
    env.advance(150);
    await settleAsync();
    expect(serverVer).toBe(9);
    expect(store.getFieldSnapshot<string>(noteKey)?.conflict).toBeNull();
    expect(store.getFieldSnapshot<string>(noteKey)?.error).toBeNull();

    // 3. Exhausting maxConflictRebases (4 consecutive sibling bumps > limit 3) transitions to error, NOT fake same-value conflict!
    const nextOpts = { ...makeNoteOpts(), serverValue: "user_typing", serverVersion: serverVer };
    store.syncServerSnapshot(nextOpts);
    store.editField(nextOpts, "second_edit");
    conflictCountToSimulate = 4;
    env.advance(150);
    await settleAsync();

    const afterExhaust = store.getFieldSnapshot<string>(noteKey)!;
    expect(afterExhaust.conflict).toBeNull();
    expect(afterExhaust.error?.attempts).toBe(4);

    // 4. Plain legacy 409 without remoteValue safely enters error state without crashing
    const legacyOpts: FieldRegistrationOptions<string> = {
      entityKey: "row:legacy",
      serverValue: "v1",
      serverVersion: 1,
      onSave: async () => {
        throw { code: "REVISION_CONFLICT" };
      },
    };
    const legacyKey = buildFieldCompositeKey("row:legacy");
    const unsubLegacy = store.subscribeField(legacyKey, () => {});
    store.editField(legacyOpts, "v2");
    env.advance(150);
    await settleAsync();
    expect(store.getFieldSnapshot<string>(legacyKey)?.error).not.toBeNull();
    expect(store.getFieldSnapshot<string>(legacyKey)?.conflict).toBeNull();

    unsub();
    unsubLegacy();
  });

  it("allocates 0 machines for 5,000 clean cells (#31), memoizes summary to 3 transitions for 500 keystrokes (#32), and cleans scopes (#33)", async () => {
    const env = new SimpleClockEnv();
    const store = createReconcilerStore({ env, config: { defaultDebounceMs: 200 } });
    const unsubs: Array<() => void> = [];

    for (let i = 0; i < 5_000; i++) {
      const k = buildFieldCompositeKey(`grid:${String(i)}`, "colA");
      unsubs.push(store.subscribeField(k, () => {}));
      expect(store.getFieldSnapshot(k)).toBeNull();
    }
    expect(store.activeMachineCount).toBe(0);

    // Subscribe top-bar summary
    let summaryNotifications = 0;
    const initialSummary = store.getSummary("grid:");
    expect(store.getSummary("grid:")).toBe(initialSummary); // Reference memoized!
    const unsubSummary = store.subscribeSummary(() => {
      summaryNotifications += 1;
    });

    const cell0Opts: FieldRegistrationOptions<string> = {
      entityKey: "grid:0",
      fieldName: "colA",
      serverValue: "",
      serverVersion: 1,
      onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
    };

    // Type 500 characters continuously
    let text = "";
    for (let i = 0; i < 500; i++) {
      text += "a";
      store.editField(cell0Opts, text);
      env.advance(50);
    }
    // Only 1 summary transition so far (dirty: 0 -> 1)!
    expect(summaryNotifications).toBe(1);
    const dirtySummaryRef = store.getSummary("grid:");
    expect(store.getSummary("grid:")).toBe(dirtySummaryRef);

    // Stop typing -> debounce fires (dirty: 1, inflight: 0 -> 1) => 2nd transition, then settles (0, 0) => 3rd transition!
    env.advance(200);
    await settleAsync();
    expect(summaryNotifications).toBe(3);

    // Unmount cell with unsaved draft (virtual scroll unmount survival) & clearScope
    store.editField({ ...cell0Opts, serverValue: text, serverVersion: 2 }, "unsaved_offscreen");
    for (const u of unsubs) {
      u();
    }
    expect(store.listPendingEntries("grid:")).toHaveLength(1);
    expect(store.listPendingEntries("other:")).toHaveLength(0);

    store.clearScope("grid:");
    expect(store.listPendingEntries("grid:")).toHaveLength(0);
    expect(store.activeMachineCount).toBe(0);
    unsubSummary();
  });

  it("property-tests random multi-column edits on a shared row never trigger false conflicts", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            col: fc.constantFrom("c1", "c2", "c3", "c4"),
            val: fc.string({ minLength: 1, maxLength: 6 }),
            delay: fc.integer({ min: 0, max: 120 }),
          }),
          { minLength: 4, maxLength: 20 }
        ),
        async (steps) => {
          const env = new SimpleClockEnv();
          const store = createReconcilerStore({ env, config: { defaultDebounceMs: 100 } });
          let serverVer = 1;
          const serverCols: Record<string, string> = {
            c1: "0",
            c2: "0",
            c3: "0",
            c4: "0",
          };

          const optsFor = (col: string): FieldRegistrationOptions<string> => ({
            entityKey: "row:prop",
            fieldName: col,
            serverValue: serverCols[col]!,
            serverVersion: serverVer,
            onSave: async (p) => {
              if (p.expectedVersion !== serverVer) {
                throw {
                  code: "REVISION_CONFLICT",
                  remoteVersion: serverVer,
                  remoteValue: serverCols[col],
                };
              }
              serverCols[col] = p.value;
              serverVer += 1;
              return { newVersion: serverVer };
            },
          });

          for (const step of steps) {
            store.editField(optsFor(step.col), step.val);
            env.advance(step.delay);
            await settleAsync();
          }
          env.advance(300);
          await settleAsync();

          expect(store.getSummary().conflictCount).toBe(0);
          expect(store.getSummary().errorCount).toBe(0);
        }
      ),
      { numRuns: 60 }
    );
  });

  it("covers config validation, maxWaitMs, validation errors, rebase-on-edit, follow-up save during inflight, and no-op clean actions", async () => {
    const defaultStore = createReconcilerStore();
    expect(defaultStore.activeMachineCount).toBe(0);
    expect(() => createReconcilerStore({ config: { defaultDebounceMs: -1 } })).toThrow(RangeError);
    expect(() =>
      createReconcilerStore({ config: { defaultRetryBaseMs: 500, defaultRetryMaxMs: 100 } })
    ).toThrow(RangeError);

    const env = new SimpleClockEnv();
    const store = createReconcilerStore({
      env,
      config: {
        defaultDebounceMs: 200,
        defaultMaxWaitMs: 350,
        defaultConflictStrategy: "rebase-on-edit",
      },
    });

    let releaseFirstSave!: () => void;
    const savedVals: string[] = [];
    const opts: FieldRegistrationOptions<string> = {
      entityKey: "row:edge",
      fieldName: "title",
      serverValue: "init",
      serverVersion: 1,
      flushOnBlur: true,
      validate: (v) => (v === "INVALID" ? "Forbidden word" : null),
      onSave: async (p) => {
        savedVals.push(p.value);
        if (savedVals.length === 1) {
          await new Promise<void>((r) => {
            releaseFirstSave = r;
          });
        }
        return { newVersion: p.expectedVersion + 1 };
      },
    };

    // Calling action helpers on an uninstantiated clean field is a safe no-op
    store.blurField(opts);
    await store.flushField(opts);
    store.acceptRemoteField(opts);
    await store.forceOverwriteField(opts);
    await store.resolveConflictField(opts, "x");

    // Validation blocks debounce & flush
    store.editField(opts, "INVALID");
    expect(store.getFieldSnapshot<string>("row:edge\u0000title")?.validationError).toBe(
      "Forbidden word"
    );
    await store.flushField(opts);
    expect(savedVals).toHaveLength(0);

    // maxWaitMs triggers save even when typing every 150ms (< 200ms debounce)
    store.focusField(opts);
    store.editField(opts, "step1");
    env.advance(150);
    store.editField(opts, "step2");
    env.advance(150);
    store.editField(opts, "step3");
    env.advance(60); // Total 360ms >= 350ms maxWaitMs!
    await settleAsync();
    expect(savedVals).toEqual(["step3"]);

    // User types more WHILE first save is inflight -> needsFollowUpSave queues follow-up automatically!
    store.editField(opts, "step4_followup");
    releaseFirstSave();
    await settleAsync();
    expect(savedVals).toEqual(["step3", "step4_followup"]);
    store.blurField(opts);

    // Conflict with rebase-on-edit strategy automatically clears conflict when user edits again
    store.editField({ ...opts, serverValue: "step4_followup", serverVersion: 3 }, "local_draft");
    store.syncServerSnapshot({
      ...opts,
      serverValue: "remote_diverged",
      serverVersion: 4,
    });
    expect(store.getFieldSnapshot<string>("row:edge\u0000title")?.conflict).not.toBeNull();
    store.editField(opts, "rebased_draft");
    const afterRebase = store.getFieldSnapshot<string>("row:edge\u0000title");
    expect(afterRebase?.conflict).toBeNull();
    expect(afterRebase?.baseVersion).toBe(4);

    store.clearScope("row:");
    expect(store.activeMachineCount).toBe(0);

    // Clear scope while one field is actively saving and sibling field is queued in coordinator
    let resolveInflightA!: (res: { newVersion: number }) => void;
    let rejectInflightB!: (err: Error) => void;
    const optA: FieldRegistrationOptions<string> = {
      entityKey: "row:unreg",
      fieldName: "a",
      serverValue: "0",
      serverVersion: 1,
      onSave: () =>
        new Promise((res) => {
          resolveInflightA = res;
        }),
    };
    const optB: FieldRegistrationOptions<string> = {
      entityKey: "row:unreg",
      fieldName: "b",
      serverValue: "0",
      serverVersion: 1,
      onSave: () =>
        new Promise((_res, rej) => {
          rejectInflightB = rej;
        }),
    };

    store.editField(optA, "a1");
    store.editField(optB, "b1");
    const flushA = store.flushField(optA);
    const flushB = store.flushField(optB);
    await Promise.resolve();
    // Reverse optB back to clean while queued -> unregisterField splices from queue!
    store.editField(optB, "0");
    // Now clearScope while optA is still inflight, then resolve optA -> hits #finishUnregistered
    store.clearScope("row:unreg");
    resolveInflightA({ newVersion: 2 });
    await Promise.all([flushA, flushB]);

    // Same for rejection after clearScope
    store.editField(optB, "b2");
    const flushB2 = store.flushField(optB);
    await Promise.resolve();
    store.clearScope("row:unreg");
    rejectInflightB(new Error("aborted"));
    await flushB2;
    expect(store.activeMachineCount).toBe(0);

    // Inflight save failure with pendingRemote snapshot + REVISION_CONFLICT where remoteValue === localValue
    let failMode: "same_val_conflict" | "retryable_with_pending" | "fatal_with_pending" =
      "same_val_conflict";
    const optFail: FieldRegistrationOptions<string> = {
      entityKey: "row:fail_edge",
      fieldName: "note",
      serverValue: "base",
      serverVersion: 1,
      onSave: async () => {
        if (failMode === "same_val_conflict") {
          throw { code: "REVISION_CONFLICT", remoteVersion: 2, remoteValue: "same_target" };
        }
        if (failMode === "retryable_with_pending") {
          throw new Error("503_transient");
        }
        throw { code: "FORBIDDEN", message: "denied" };
      },
    };

    // 1) REVISION_CONFLICT with remoteValue === localValue converges cleanly to clean state!
    store.editField(optFail, "same_target");
    await store.flushField(optFail);
    expect(store.getFieldSnapshot<string>("row:fail_edge\u0000note")?.isDirty ?? false).toBe(false);

    // 2) Retryable failure while pendingRemote arrived during inflight applies pendingRemote
    failMode = "retryable_with_pending";
    let releaseGate!: () => void;
    const gatedOpt: FieldRegistrationOptions<string> = {
      ...optFail,
      serverValue: "same_target",
      serverVersion: 2,
      onSave: async () => {
        await new Promise<void>((r) => {
          releaseGate = r;
        });
        if (failMode === "retryable_with_pending") {
          throw new Error("503_transient");
        }
        throw { code: "FORBIDDEN" };
      },
    };
    store.editField(gatedOpt, "draft_v2");
    const pRetry = store.flushField(gatedOpt);
    await Promise.resolve();
    store.syncServerSnapshot({ ...gatedOpt, serverValue: "same_target", serverVersion: 3 });
    releaseGate();
    await pRetry;

    // 3) Non-retryable failure while pendingRemote arrived during inflight
    failMode = "fatal_with_pending";
    const pFatal = store.flushField(gatedOpt);
    await Promise.resolve();
    store.syncServerSnapshot({ ...gatedOpt, serverValue: "same_target", serverVersion: 4 });
    releaseGate();
    await pFatal;
    store.clearScope("row:fail_edge");

    // Queued sibling enters IME composition while first column is saving -> pump skips beginInflightSave() === null cleanly!
    let finishCol1!: () => void;
    const col1Opt: FieldRegistrationOptions<string> = {
      entityKey: "row:ime_queue",
      fieldName: "c1",
      serverValue: "0",
      serverVersion: 1,
      onSave: async (p) => {
        await new Promise<void>((r) => {
          finishCol1 = r;
        });
        return { newVersion: p.expectedVersion + 1 };
      },
    };
    const col2Opt: FieldRegistrationOptions<string> = {
      entityKey: "row:ime_queue",
      fieldName: "c2",
      serverValue: "0",
      serverVersion: 1,
      onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
    };

    store.editField(col1Opt, "1");
    store.editField(col2Opt, "2");
    const f1 = store.flushField(col1Opt);
    // Re-flushing already active inflight field attaches second waiter cleanly
    const f1Dup = store.flushField(col1Opt);
    const f2 = store.flushField(col2Opt);
    await Promise.resolve();
    // While c1 is inflight and c2 is queued, user starts IME on c2 -> beginInflightSave returns null when dequeued!
    store.compositionStartField(col2Opt);
    finishCol1();
    await Promise.all([f1, f1Dup, f2]);
    store.clearScope("row:ime_queue");
  });

  it("coalesces multi-column row edits into 1 atomic onSaveEntityPatch, projects per-field remoteValues conflicts, and triggers ReconcilerObserver safely", async () => {
    const conflicts: Array<{ entityKey: string; fieldName: string; remoteVal: unknown }> = [];
    const saveErrors: Array<{ fieldName: string; attempts: number; willRetry: boolean }> = [];
    const patchCalls: Array<{
      entityKey: string;
      patches: Readonly<Record<string, unknown>>;
      expectedVersion: number;
    }> = [];

    let patchBehavior: "normalize_ok" | "partial_conflict" | "transient_then_fatal" =
      "normalize_ok";

    const store = createReconcilerStore({
      config: { defaultMaxRetries: 1, defaultRetryBaseMs: 10, defaultRetryMaxMs: 20 },
      observer: {
        onConflict: (ev) => {
          conflicts.push({
            entityKey: ev.entityKey,
            fieldName: ev.fieldName,
            remoteVal: ev.conflict.remoteValue,
          });
          throw new Error("Telemetry bug inside onConflict must be isolated");
        },
        onSaveError: (ev) => {
          saveErrors.push({
            fieldName: ev.fieldName,
            attempts: ev.attempts,
            willRetry: ev.willRetry,
          });
          throw new Error("Telemetry bug inside onSaveError must be isolated");
        },
      },
      onSaveEntityPatch: async (params) => {
        patchCalls.push({
          entityKey: params.entityKey,
          patches: params.patches,
          expectedVersion: params.expectedVersion,
        });
        if (patchBehavior === "normalize_ok") {
          return {
            newVersion: params.expectedVersion + 1,
            savedValues:
              typeof params.patches.title === "string"
                ? { title: params.patches.title.trim() }
                : undefined,
          };
        }
        if (patchBehavior === "partial_conflict") {
          // Next rebase call succeeds!
          patchBehavior = "normalize_ok";
          throw {
            code: "REVISION_CONFLICT",
            remoteVersion: params.expectedVersion + 1,
            remoteValues: {
              title: "ColleagueTitle", // diverged from base "TrimmedTitle" -> conflict on title!
              note: "InitNote", // matches base "InitNote" -> automatic rebase on note!
            },
          };
        }
        throw { code: "FORBIDDEN", status: 403 };
      },
    });

    const makeCol = (
      fieldName: string,
      serverValue: string,
      serverVersion: number
    ): FieldRegistrationOptions<string> => ({
      entityKey: "row:batch1",
      fieldName,
      serverValue,
      serverVersion,
      onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
    });

    const titleV1 = makeCol("title", "InitTitle", 1);
    const ownerV1 = makeCol("owner", "Alice", 1);
    const statusV1 = makeCol("status", "Todo", 1);

    // Activate statusV1 (sibling untouched during batch 1) by focusing it so we can verify sibling version fast-forward + inspectActiveFields
    store.focusField(statusV1);
    store.editField(titleV1, "  TrimmedTitle  ");
    store.editField(ownerV1, "Bob");

    expect(store.inspectActiveFields("row:batch1")).toHaveLength(3);
    expect(store.inspectActiveFields("other:")).toHaveLength(0);

    // Synchronous multi-column flush coalesces into 1 single atomic onSaveEntityPatch call!
    await Promise.all([store.flushField(titleV1), store.flushField(ownerV1)]);
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]).toEqual({
      entityKey: "row:batch1",
      patches: { title: "  TrimmedTitle  ", owner: "Bob" },
      expectedVersion: 1,
    });
    // untouched sibling statusV1 fast-forwarded to version 2!
    expect(store.getFieldSnapshot("row:batch1\u0000status")?.baseVersion).toBe(2);
    store.blurField(statusV1);

    // Phase 2: Partial row conflict — edit both title and note at v2; title conflicts while note auto-rebases and saves!
    patchBehavior = "partial_conflict";
    const titleV2 = makeCol("title", "TrimmedTitle", 2);
    const noteV2 = makeCol("note", "InitNote", 2);
    store.editField(titleV2, "MyConflictingTitle");
    store.editField(noteV2, "MyCleanNote");

    await Promise.all([store.flushField(titleV2), store.flushField(noteV2)]);
    await Promise.resolve();
    await Promise.resolve();

    // Call #2 failed with partial conflict (v2 -> remote v3); Call #3 automatically rebased & saved ONLY `note` at expectedVersion=3!
    expect(patchCalls).toHaveLength(3);
    expect(patchCalls[1]?.patches).toEqual({
      title: "MyConflictingTitle",
      note: "MyCleanNote",
    });
    expect(patchCalls[2]).toEqual({
      entityKey: "row:batch1",
      patches: { note: "MyCleanNote" },
      expectedVersion: 3,
    });

    // title is in conflict state (observer.onConflict recorded it despite throwing!), while note is clean!
    expect(store.getFieldSnapshot("row:batch1\u0000title")?.conflict?.remoteValue).toBe(
      "ColleagueTitle"
    );
    expect(store.getFieldSnapshot("row:batch1\u0000note")).toBeNull();
    expect(conflicts).toEqual([
      { entityKey: "row:batch1", fieldName: "title", remoteVal: "ColleagueTitle" },
    ]);

    // Phase 3: Non-retryable error triggers observer.onSaveError(willRetry: false)
    patchBehavior = "transient_then_fatal";
    const ownerV4 = makeCol("owner", "Bob", 4);
    store.editField(ownerV4, "Charlie");
    await store.flushField(ownerV4);
    expect(saveErrors).toEqual([{ fieldName: "owner", attempts: 1, willRetry: false }]);
    store.clearScope("row:batch1");
  });
});
