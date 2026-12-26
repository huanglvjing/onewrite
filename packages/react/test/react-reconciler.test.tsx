import {
  createReconcilerStore,
  createWatermarkTracker,
  type ReconcilerEnvironment,
  type SaveFieldFn,
} from "@onewrite/reconciler";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useEffect, useState, type ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  createWatermarkedQueryFn,
  OneWriteProvider,
  useOneWriteContext,
  useReconcilerSummary,
  useStreamInvalidation,
  useSyncedField,
  useUnsavedGuard,
} from "../src/index.ts";

class TestDomClock implements ReconcilerEnvironment {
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
  readonly randomUUID = (): string => `dom_${String(this.id++)}`;

  advance(delta: number): void {
    const end = this.ms + delta;
    while (true) {
      let nextId: number | null = null;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at <= end && t.at < nextAt) {
          nextAt = t.at;
          nextId = id;
        }
      }
      if (nextId === null) {
        break;
      }
      const entry = this.timers.get(nextId)!;
      this.timers.delete(nextId);
      this.ms = entry.at;
      entry.fn();
    }
    this.ms = end;
  }
}

afterEach(() => {
  cleanup();
});

describe("@onewrite/react bindings under StrictMode", () => {
  it("throws descriptive error when used outside OneWriteProvider and supports default Provider instances", () => {
    function BareHook(): null {
      useOneWriteContext();
      return null;
    }
    expect(() => render(<BareHook />)).toThrow(/OneWriteProvider/);

    function DefaultProviderChild(): ReactElement {
      const summary = useReconcilerSummary();
      return <span data-testid="cnt">{summary.dirtyCount}</span>;
    }
    render(
      <StrictMode>
        <OneWriteProvider>
          <DefaultProviderChild />
        </OneWriteProvider>
      </StrictMode>
    );
    expect(screen.getByTestId("cnt").textContent).toBe("0");
  });

  it("converges identically across Chromium (input->compositionend) and WebKit/Safari (compositionend->input) IME orderings (#27)", async () => {
    async function runImeSequence(engine: "chromium" | "webkit"): Promise<string[]> {
      const clock = new TestDomClock();
      const store = createReconcilerStore({ env: clock, config: { defaultDebounceMs: 200 } });
      const saved: string[] = [];

      function NoteInput(): ReactElement {
        const field = useSyncedField<string>({
          entityKey: `ime:${engine}`,
          serverValue: "前缀：",
          serverVersion: 1,
          onSave: async (p) => {
            saved.push(p.value);
            return { newVersion: p.expectedVersion + 1 };
          },
        });
        return <input aria-label={`note-${engine}`} {...field.inputProps} />;
      }

      const view = render(
        <StrictMode>
          <OneWriteProvider store={store}>
            <NoteInput />
          </OneWriteProvider>
        </StrictMode>
      );
      const input = view.getByLabelText(`note-${engine}`) as HTMLInputElement;

      act(() => {
        fireEvent.focus(input);
        fireEvent.compositionStart(input);
      });

      if (engine === "chromium") {
        act(() => {
          fireEvent.change(input, { target: { value: "前缀：zhongwen" } });
          clock.advance(500);
        });
        expect(saved).toHaveLength(0);
        act(() => {
          fireEvent.change(input, { target: { value: "前缀：中文输入" } });
          fireEvent.compositionEnd(input);
        });
      } else {
        act(() => {
          fireEvent.change(input, { target: { value: "前缀：zhongwen" } });
          clock.advance(500);
        });
        expect(saved).toHaveLength(0);
        act(() => {
          // WebKit fires compositionend BEFORE the final committed change event
          fireEvent.compositionEnd(input);
          fireEvent.change(input, { target: { value: "前缀：中文输入" } });
        });
      }

      await act(async () => {
        clock.advance(200);
        await Promise.resolve();
      });

      view.unmount();
      return saved;
    }

    const chromiumSaved = await runImeSequence("chromium");
    const webkitSaved = await runImeSequence("webkit");
    expect(chromiumSaved).toEqual(["前缀：中文输入"]);
    expect(webkitSaved).toEqual(["前缀：中文输入"]);
  });

  it("protects IME & dirty drafts across 10 consecutive remote refreshes while updating clean sibling cells immediately (#26)", () => {
    const clock = new TestDomClock();
    const store = createReconcilerStore({ env: clock, config: { defaultDebounceMs: 800 } });

    function DualFieldForm({
      remoteNote,
      remoteBadge,
      ver,
    }: {
      readonly remoteNote: string;
      readonly remoteBadge: string;
      readonly ver: number;
    }): ReactElement {
      const note = useSyncedField<string>({
        entityKey: "form:26",
        fieldName: "note",
        serverValue: remoteNote,
        serverVersion: ver,
        onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
      });
      const cleanBadge = useSyncedField<string>({
        entityKey: "form:26",
        fieldName: "badge",
        serverValue: remoteBadge,
        serverVersion: ver,
        onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
      });
      return (
        <div>
          <input aria-label="dirty-note" {...note.inputProps} />
          <span data-testid="clean-badge">{cleanBadge.value}</span>
        </div>
      );
    }

    const view = render(
      <StrictMode>
        <OneWriteProvider store={store}>
          <DualFieldForm remoteNote="init_note" remoteBadge="badge_0" ver={1} />
        </OneWriteProvider>
      </StrictMode>
    );
    const input = screen.getByLabelText("dirty-note") as HTMLInputElement;

    // Phase A: 10 remote refreshes during CJK Pinyin IME composition
    act(() => {
      fireEvent.focus(input);
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "init_note_pinyin" } });
    });
    for (let i = 1; i <= 10; i++) {
      view.rerender(
        <StrictMode>
          <OneWriteProvider store={store}>
            <DualFieldForm
              remoteNote="init_note"
              remoteBadge={`badge_ime_${String(i)}`}
              ver={1 + i}
            />
          </OneWriteProvider>
        </StrictMode>
      );
    }
    expect(input.value).toBe("init_note_pinyin");
    expect(screen.getByTestId("clean-badge").textContent).toBe("badge_ime_10");

    // Phase B: Finish IME into dirty draft, then inject 10 more remote refreshes
    act(() => {
      fireEvent.change(input, { target: { value: "用户敲了一半的中文草稿" } });
      fireEvent.compositionEnd(input);
    });
    for (let i = 1; i <= 10; i++) {
      view.rerender(
        <StrictMode>
          <OneWriteProvider store={store}>
            <DualFieldForm
              remoteNote="init_note"
              remoteBadge={`badge_dirty_${String(i)}`}
              ver={11 + i}
            />
          </OneWriteProvider>
        </StrictMode>
      );
    }
    expect(input.value).toBe("用户敲了一半的中文草稿");
    expect(screen.getByTestId("clean-badge").textContent).toBe("badge_dirty_10");
  });

  it("mounts 5,000 clean cells under <StrictMode> with 0 machines & 0 tearing re-renders (#31), and re-renders TopBarSummary only 3 times under <StrictMode> across 500 keystrokes (#32)", async () => {
    const clock = new TestDomClock();
    const store = createReconcilerStore({ env: clock, config: { defaultDebounceMs: 200 } });
    const noopSave: SaveFieldFn<string> = async (p) => ({ newVersion: p.expectedVersion + 1 });
    let totalCellRenderCalls = 0;

    function Cell({ idx }: { readonly idx: number }): ReactElement {
      totalCellRenderCalls += 1;
      const f = useSyncedField<string>({
        entityKey: `row:${String(idx)}`,
        fieldName: "c",
        serverValue: "v",
        serverVersion: 1,
        onSave: noopSave,
      });
      return <span>{f.value}</span>;
    }

    const gridView = render(
      <StrictMode>
        <OneWriteProvider store={store}>
          <div>
            {Array.from({ length: 5_000 }, (_, i) => (
              <Cell key={i} idx={i} />
            ))}
          </div>
        </OneWriteProvider>
      </StrictMode>
    );
    expect(store.activeMachineCount).toBe(0);
    // In React 19 StrictMode, initial mount invokes each pure component twice (2 * 5,000 = 10,000); tearing or useEffect store mutation would trigger extra post-commit re-renders (> 10,000)!
    expect(totalCellRenderCalls).toBe(10_000);
    gridView.unmount();

    // Measure exact TopBarSummary committed renders under <StrictMode>
    let summaryCommitEffects = 0;
    function TopBar(): ReactElement {
      const s = useReconcilerSummary("editor:");
      useEffect(() => {
        summaryCommitEffects += 1;
      });
      return (
        <div data-testid="summary">
          {s.dirtyCount}:{s.inflightCount}
        </div>
      );
    }

    function Editor(): ReactElement {
      const [srv, setSrv] = useState({ val: "", ver: 1 });
      const f = useSyncedField<string>({
        entityKey: "editor:1",
        serverValue: srv.val,
        serverVersion: srv.ver,
        onSave: async (p) => {
          const nextVer = p.expectedVersion + 1;
          setSrv({ val: p.value, ver: nextVer });
          return { newVersion: nextVer };
        },
      });
      return <input aria-label="editor-input" {...f.inputProps} />;
    }

    render(
      <StrictMode>
        <OneWriteProvider store={store}>
          <TopBar />
          <Editor />
        </OneWriteProvider>
      </StrictMode>
    );
    const baselineCommits = summaryCommitEffects;
    const editorInput = screen.getByLabelText("editor-input");

    let acc = "";
    act(() => {
      for (let i = 0; i < 500; i++) {
        acc += "x";
        fireEvent.change(editorInput, { target: { value: acc } });
        clock.advance(20);
      }
    });
    // Transition #1: dirty 0 -> 1 (middle 499 keystrokes caused ZERO TopBar commits!)
    expect(summaryCommitEffects - baselineCommits).toBe(1);

    await act(async () => {
      clock.advance(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    // Transition #2 (inflight 0 -> 1) + Transition #3 (settled back to 0:0) => total 3!
    expect(summaryCommitEffects - baselineCommits).toBe(3);
  });

  it("integrates with TanStack Query v5 without cold-cache undefined errors or stale slow-read regressions (#34, #35) and guards unsaved scope (#33)", async () => {
    const clock = new TestDomClock();
    const store = createReconcilerStore({ env: clock });
    const watermark = createWatermarkTracker({ env: clock });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let currentResponse = { epoch: "e1", seq: 10, data: "doc_v10" };
    let refetchTriggered = 0;
    let invalidationCallbackCount = 0;

    // Invalidation at seq=11 arrives BEFORE initial cold-cache query resolves at seq=10
    watermark.applyStreamPacket({
      epoch: "e1",
      fromSeq: 11,
      toSeq: 11,
      changes: [{ resource: "doc", kind: "exact", keys: ["d1"] }],
    });

    function QueryBoard(): ReactElement {
      const [showInput, setShowInput] = useState(true);
      const guard = useUnsavedGuard({ prefix: "guard:", blockWindowUnload: true });

      useStreamInvalidation({
        onResourceChanges: () => {
          invalidationCallbackCount += 1;
          void queryClient.invalidateQueries({ queryKey: ["doc", "d1"] });
        },
        onFullResync: () => {
          void queryClient.invalidateQueries();
        },
      });

      const query = useQuery({
        queryKey: ["doc", "d1"],
        queryFn: createWatermarkedQueryFn({
          watermark,
          queryKey: "doc:d1",
          watchedResources: ["doc"],
          fetchEnvelope: async () => currentResponse,
          onBackgroundRefetchNeeded: () => {
            refetchTriggered += 1;
            currentResponse = { epoch: "e1", seq: 11, data: "doc_v11_auto_refetched" };
            setTimeout(() => {
              void queryClient.refetchQueries({ queryKey: ["doc", "d1"] });
            }, 0);
          },
        }),
      });

      return (
        <div>
          <div data-testid="q-data">{query.data ?? "loading"}</div>
          <div data-testid="q-err">{String(query.isError)}</div>
          <div data-testid="unsaved">{String(guard.hasUnsavedChanges)}</div>
          <button onClick={() => setShowInput(false)}>unmount-row</button>
          <button onClick={() => guard.clearScope()}>clear-scope</button>
          {showInput && <GuardedCell />}
        </div>
      );
    }

    function GuardedCell(): ReactElement {
      const f = useSyncedField<number>({
        entityKey: "guard:cell1",
        serverValue: 10,
        serverVersion: 1,
        debounceMs: 5_000,
        onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
      });
      return (
        <button onClick={() => f.setValue(99)} data-testid="custom-val">
          {f.value}
        </button>
      );
    }

    render(
      <QueryClientProvider client={queryClient}>
        <OneWriteProvider store={store} watermark={watermark}>
          <QueryBoard />
        </OneWriteProvider>
      </QueryClientProvider>
    );

    // Cold cache initially accepted seq=10 (isError === false) AND automatically background-refetched to seq=11 (#34)!
    await waitFor(() => {
      expect(screen.getByTestId("q-data").textContent).toBe("doc_v11_auto_refetched");
    });
    expect(screen.getByTestId("q-err").textContent).toBe("false");
    expect(refetchTriggered).toBe(1);

    // Deterministic waitForSeq (#37): wait without sleep() and assert invalidation callback already ran upon resolution
    const beforeInvalidations = invalidationCallbackCount;
    const waitSeq18 = watermark.waitForSeq(18);
    act(() => {
      watermark.applyStreamPacket({
        epoch: "e1",
        fromSeq: 18,
        toSeq: 18,
        changes: [{ resource: "doc", kind: "exact", keys: ["d1"] }],
      });
    });
    await waitSeq18;
    expect(invalidationCallbackCount).toBe(beforeInvalidations + 1);

    // Advance query to seq=15, then return stale slow read seq=12 -> UI must NOT regress to v12 or flip isError!
    currentResponse = { epoch: "e1", seq: 15, data: "doc_v15" };
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["doc", "d1"] });
    });
    await waitFor(() => {
      expect(screen.getByTestId("q-data").textContent).toBe("doc_v15");
    });

    currentResponse = { epoch: "e1", seq: 12, data: "doc_v12_stale" };
    await act(async () => {
      await queryClient.refetchQueries({ queryKey: ["doc", "d1"] });
    });
    await waitFor(() => {
      expect(screen.getByTestId("q-data").textContent).toBe("doc_v15");
    });
    expect(screen.getByTestId("q-err").textContent).toBe("false");

    // Non-string custom control setValue + offscreen unmount survival + beforeunload guard
    act(() => {
      fireEvent.click(screen.getByTestId("custom-val"));
    });
    expect(screen.getByTestId("unsaved").textContent).toBe("true");

    const unloadEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    act(() => {
      fireEvent.click(screen.getByText("unmount-row"));
    });
    // Still unsaved even after virtual scroll unmounted the cell!
    expect(screen.getByTestId("unsaved").textContent).toBe("true");

    act(() => {
      fireEvent.click(screen.getByText("clear-scope"));
    });
    expect(screen.getByTestId("unsaved").textContent).toBe("false");

    // Trigger resource changes AND full resync on watermark after mount to verify both branches of useStreamInvalidation
    act(() => {
      watermark.applyStreamPacket({
        epoch: "e1",
        fromSeq: 16,
        toSeq: 16,
        changes: [{ resource: "doc", kind: "exact", keys: ["d1"] }],
      });
      watermark.applyStreamPacket({
        epoch: "e1",
        fromSeq: 17,
        toSeq: 17,
        changes: [],
      });
      watermark.triggerFullResync("e2", 1);
    });
  });

  it("exercises manual flush and conflict resolution hooks (acceptRemote, forceOverwrite, resolveConflict) in useSyncedField (#25)", async () => {
    const clock = new TestDomClock();
    const store = createReconcilerStore({ env: clock });
    const saved: Array<{ val: string; ver: number }> = [];

    function ConflictHarness({
      srvVal,
      srvVer,
    }: {
      readonly srvVal: string;
      readonly srvVer: number;
    }): ReactElement {
      const f = useSyncedField<string>({
        entityKey: "doc:conflict",
        serverValue: srvVal,
        serverVersion: srvVer,
        onSave: async (p) => {
          saved.push({ val: p.value, ver: p.expectedVersion });
          return { newVersion: p.expectedVersion + 1 };
        },
      });
      return (
        <div>
          <input aria-label="cf-input" {...f.inputProps} />
          <span data-testid="cf-state">{f.conflict ? "CONFLICT" : "OK"}</span>
          <button onClick={() => void f.flush()}>btn-flush</button>
          <button onClick={() => f.acceptRemote()}>btn-accept</button>
          <button onClick={() => void f.forceOverwrite()}>btn-force</button>
          <button onClick={() => void f.resolveConflict("merged_text")}>btn-merge</button>
        </div>
      );
    }

    const view = render(
      <OneWriteProvider store={store}>
        <ConflictHarness srvVal="base" srvVer={1} />
      </OneWriteProvider>
    );

    const input = screen.getByLabelText("cf-input");

    // 1. Edit -> conflict via rerender with remote v2 -> acceptRemote
    act(() => {
      fireEvent.change(input, { target: { value: "local_1" } });
    });
    view.rerender(
      <OneWriteProvider store={store}>
        <ConflictHarness srvVal="remote_2" srvVer={2} />
      </OneWriteProvider>
    );
    expect(screen.getByTestId("cf-state").textContent).toBe("CONFLICT");
    act(() => {
      fireEvent.click(screen.getByText("btn-accept"));
    });
    expect(screen.getByTestId("cf-state").textContent).toBe("OK");

    // 2. Edit -> conflict with remote v3 -> forceOverwrite
    act(() => {
      fireEvent.change(input, { target: { value: "local_force" } });
    });
    view.rerender(
      <OneWriteProvider store={store}>
        <ConflictHarness srvVal="remote_3" srvVer={3} />
      </OneWriteProvider>
    );
    await act(async () => {
      fireEvent.click(screen.getByText("btn-force"));
      await Promise.resolve();
    });
    expect(saved.at(-1)).toEqual({ val: "local_force", ver: 3 });

    // 3. Edit -> conflict with remote v5 -> resolveConflict("merged_text") & manual flush
    view.rerender(
      <OneWriteProvider store={store}>
        <ConflictHarness srvVal="local_force" srvVer={4} />
      </OneWriteProvider>
    );
    act(() => {
      fireEvent.change(input, { target: { value: "local_5" } });
    });
    view.rerender(
      <OneWriteProvider store={store}>
        <ConflictHarness srvVal="remote_5" srvVer={5} />
      </OneWriteProvider>
    );
    await act(async () => {
      fireEvent.click(screen.getByText("btn-merge"));
      await Promise.resolve();
    });
    expect(saved.at(-1)).toEqual({ val: "merged_text", ver: 5 });

    act(() => {
      fireEvent.change(input, { target: { value: "manual_flush" } });
    });
    await act(async () => {
      fireEvent.click(screen.getByText("btn-flush"));
      await Promise.resolve();
    });
    expect(saved.at(-1)?.val).toBe("manual_flush");
  });

  it("flushes with previous task closure, unfreezes IME, and GCs old machine when switching entityKey without a React key prop", async () => {
    const clock = new TestDomClock();
    const store = createReconcilerStore({ env: clock });
    const savesByTask: Array<{ taskId: string; value: string }> = [];

    function KeylessDetailDrawer({
      taskId,
      serverNote,
    }: {
      readonly taskId: string;
      readonly serverNote: string;
    }): ReactElement {
      const note = useSyncedField<string>({
        entityKey: `task:${taskId}`,
        fieldName: "note",
        serverValue: serverNote,
        serverVersion: 1,
        debounceMs: 800,
        flushOnBlur: true,
        onSave: async ({ value, expectedVersion }) => {
          savesByTask.push({ taskId, value });
          return { newVersion: expectedVersion + 1, savedValue: value.trim() };
        },
      });
      return <input aria-label="drawer-note" {...note.inputProps} />;
    }

    const view = render(
      <OneWriteProvider store={store}>
        <KeylessDetailDrawer taskId="1" serverNote="init-1" />
      </OneWriteProvider>
    );

    const input = screen.getByLabelText("drawer-note") as HTMLInputElement;

    // 1. Focus task:1, start IME composition & type draft with trailing space, then switch directly to task:2 WITHOUT blurring!
    act(() => {
      fireEvent.focus(input);
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "draft for task 1  " } });
    });
    expect(store.activeMachineCount).toBe(1);

    await act(async () => {
      view.rerender(
        <OneWriteProvider store={store}>
          <KeylessDetailDrawer taskId="2" serverNote="init-2" />
        </OneWriteProvider>
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // task:1 must have flushed using taskId="1" closure (NOT taskId="2"!) and immediately GC'd to 0 active machines!
    expect(savesByTask).toEqual([{ taskId: "1", value: "draft for task 1  " }]);
    expect(input.value).toBe("init-2");
    expect(store.activeMachineCount).toBe(0);
  });
});
