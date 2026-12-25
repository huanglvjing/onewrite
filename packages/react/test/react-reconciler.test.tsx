import {
  createReconcilerStore,
  createWatermarkTracker,
  type ReconcilerEnvironment,
  type SaveFieldFn,
} from "@onewrite/reconciler";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useState, type ReactElement } from "react";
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

  it("mounts 5,000 clean cells with 0 machines (#31) and re-renders TopBarSummary only 3 times across 500 keystrokes (#32)", async () => {
    const clock = new TestDomClock();
    const store = createReconcilerStore({ env: clock, config: { defaultDebounceMs: 200 } });
    const noopSave: SaveFieldFn<string> = async (p) => ({ newVersion: p.expectedVersion + 1 });

    function Cell({ idx }: { readonly idx: number }): ReactElement {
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
      <OneWriteProvider store={store}>
        <div>
          {Array.from({ length: 5_000 }, (_, i) => (
            <Cell key={i} idx={i} />
          ))}
        </div>
      </OneWriteProvider>
    );
    expect(store.activeMachineCount).toBe(0);
    gridView.unmount();

    // Now measure exact TopBarSummary renders across 500 character typing + save lifecycle
    let summaryRenderCount = 0;
    function TopBar(): ReactElement {
      summaryRenderCount += 1;
      const s = useReconcilerSummary("editor:");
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
      <OneWriteProvider store={store}>
        <TopBar />
        <Editor />
      </OneWriteProvider>
    );
    const baselineRenders = summaryRenderCount;
    const editorInput = screen.getByLabelText("editor-input");

    let acc = "";
    act(() => {
      for (let i = 0; i < 500; i++) {
        acc += "x";
        fireEvent.change(editorInput, { target: { value: acc } });
        clock.advance(20);
      }
    });
    // Transition #1: dirty 0 -> 1
    expect(summaryRenderCount - baselineRenders).toBe(1);

    await act(async () => {
      clock.advance(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    // Transition #2 (inflight 0 -> 1) + Transition #3 (settled back to 0:0) => total 3!
    expect(summaryRenderCount - baselineRenders).toBe(3);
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

    await waitFor(() => {
      expect(screen.getByTestId("q-data").textContent).toBe("doc_v10");
    });
    expect(screen.getByTestId("q-err").textContent).toBe("false");
    expect(refetchTriggered).toBeGreaterThanOrEqual(1);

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
});
