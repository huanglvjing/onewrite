// @vitest-environment jsdom
import { createReconcilerStore, type ReconcilerEnvironment } from "@onewrite/reconciler";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactElement } from "react";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryTaskBackend,
  VirtualTaskBoard,
  type GridTaskRow,
} from "../src/index.ts";

class BoardClock implements ReconcilerEnvironment {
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
  readonly randomUUID = (): string => `b_${String(this.id++)}`;

  advance(delta: number): void {
    const end = this.ms + delta;
    while (true) {
      let pick: number | null = null;
      let pickAt = Infinity;
      for (const [k, t] of this.timers) {
        if (t.at <= end && t.at < pickAt) {
          pickAt = t.at;
          pick = k;
        }
      }
      if (pick === null) {
        break;
      }
      const task = this.timers.get(pick)!;
      this.timers.delete(pick);
      this.ms = task.at;
      task.fn();
    }
    this.ms = end;
  }
}

afterEach(() => {
  cleanup();
});

describe("Stage 0 Showcase: VirtualTaskBoard under concurrent AI batch writes + Pinyin IME + multi-column row edits", () => {
  it("preserves user's 40-char Chinese Pinyin draft and avoids row-version self-conflict while AI marks 15 tasks urgent", async () => {
    const clock = new BoardClock();
    const store = createReconcilerStore({ env: clock, config: { defaultDebounceMs: 800 } });

    const initialRows: GridTaskRow[] = Array.from({ length: 20 }, (_, i) => ({
      id: `t_${String(i + 1)}`,
      title: `任务 ${String(i + 1)}`,
      priority: "normal",
      note: "原始备注",
      version: 1,
    }));
    const backend = new InMemoryTaskBackend(initialRows);

    let triggerAiPush!: () => void;

    function HostApp(): ReactElement {
      const [rows, setRows] = useState<readonly GridTaskRow[]>(() => backend.snapshot());
      triggerAiPush = () => {
        const ids = Array.from({ length: 15 }, (_, i) => `t_${String(i + 1)}`);
        setRows(backend.markUrgentByAiBatch(ids));
      };
      return (
        <VirtualTaskBoard
          store={store}
          rows={rows}
          backend={backend}
          onSaved={() => setRows(backend.snapshot())}
        />
      );
    }

    render(<HostApp />);

    const title1 = screen.getByLabelText("title-t_1") as HTMLInputElement;
    const note1 = screen.getByLabelText("note-t_1") as HTMLInputElement;

    // 1. User edits Title on Row 1 AND immediately tabs to Note on Row 1 starting Chinese Pinyin IME
    act(() => {
      fireEvent.focus(title1);
      fireEvent.change(title1, { target: { value: "核心架构定稿" } });
      fireEvent.blur(title1);

      fireEvent.focus(note1);
      fireEvent.compositionStart(note1);
      fireEvent.change(note1, {
        target: { value: "这是一段四十个字的重要中文备注正在输入pinyin" },
      });
    });

    // 2. Background AI batch-marks 15 tasks (including Row 1!) as urgent -> Row 1 version bumps 1 -> 2!
    act(() => {
      triggerAiPush();
    });

    // Left badge & priority column update immediately, while user's Pinyin input is untouched!
    expect(screen.getByTestId("urgent-badge").textContent).toBe("紧急任务:15");
    expect(screen.getByTestId("priority-t_1").textContent).toBe("urgent");
    expect(note1.value).toBe("这是一段四十个字的重要中文备注正在输入pinyin");

    // 3. Title's 800ms debounce fires (auto-rebases onto Row 1 v2 -> saves v3!), while Note is STILL composing so Note doesn't fire yet
    await act(async () => {
      clock.advance(800);
      for (let i = 0; i < 12; i++) {
        await Promise.resolve();
      }
    });
    expect(backend.snapshot()[0]?.title).toBe("核心架构定稿");
    expect(backend.snapshot()[0]?.version).toBe(3);
    expect(note1.value).toBe("这是一段四十个字的重要中文备注正在输入pinyin");

    // 4. User finishes Pinyin composition and pauses 800ms -> Note saves smoothly at v3 -> v4 with trimmed text!
    const finalNote = "这是一段四十个字的重要中文备注正在输入拼音选词完成后停手零点八秒自动丝滑保存落库";
    act(() => {
      fireEvent.change(note1, { target: { value: `${finalNote}  ` } });
      fireEvent.compositionEnd(note1);
    });

    await act(async () => {
      clock.advance(800);
      for (let i = 0; i < 12; i++) {
        await Promise.resolve();
      }
    });

    // While still focused, input keeps trailing spaces (no cursor jump!), but dirtyCount is already 0!
    expect(note1.value).toBe(`${finalNote}  `);
    expect(screen.getByTestId("board-status").textContent).toBe(
      "all-synced|dirty=0|inflight=0|conflict=0"
    );

    // Upon blur, trailing spaces snap cleanly to server-trimmed canonical text
    act(() => {
      fireEvent.blur(note1);
    });
    expect(note1.value).toBe(finalNote);
    expect(backend.snapshot()[0]).toEqual({
      id: "t_1",
      title: "核心架构定稿",
      priority: "urgent",
      note: finalNote,
      version: 4,
    });
  });
});
