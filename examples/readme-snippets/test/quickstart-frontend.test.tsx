// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// --- SNIPPET:QUICKSTART_FRONTEND:START ---
import { OneWriteProvider, useReconcilerSummary, useSyncedField } from "@onewrite/react";
import { createReconcilerStore, type SaveFieldResult } from "@onewrite/reconciler";

const reconcilerStore = createReconcilerStore({
  config: { defaultDebounceMs: 400 },
});

export interface TaskNoteEditorProps {
  readonly taskId: string;
  readonly serverTitle: string;
  readonly serverNote: string;
  readonly serverVersion: number;
  readonly saveField: (params: {
    readonly field: "title" | "note";
    readonly value: string;
    readonly expectedVersion: number;
  }) => Promise<SaveFieldResult<string>>;
}

function SaveStatusBadge() {
  const summary = useReconcilerSummary("task:");
  if (summary.conflictCount > 0) return <span>Conflict detected</span>;
  if (summary.dirtyCount > 0 || summary.inflightCount > 0) return <span>Saving...</span>;
  return <span>All changes saved</span>;
}

export function TaskNoteFields(props: TaskNoteEditorProps) {
  const entityKey = `task:${props.taskId}`;

  const title = useSyncedField<string>({
    entityKey,
    fieldName: "title",
    serverValue: props.serverTitle,
    serverVersion: props.serverVersion,
    onSave: ({ value, expectedVersion }) =>
      props.saveField({ field: "title", value, expectedVersion }),
  });

  const note = useSyncedField<string>({
    entityKey,
    fieldName: "note",
    serverValue: props.serverNote,
    serverVersion: props.serverVersion,
    onSave: ({ value, expectedVersion }) =>
      props.saveField({ field: "note", value, expectedVersion }),
  });

  return (
    <div>
      <SaveStatusBadge />
      <input aria-label="Task title" {...title.inputProps} />
      <textarea aria-label="Task note" {...note.inputProps} />
      {note.conflict ? (
        <div>
          <span>Remote updated to: {note.conflict.remoteValue}</span>
          <button type="button" onClick={() => note.acceptRemote()}>
            Accept remote
          </button>
          <button type="button" onClick={() => void note.forceOverwrite()}>
            Overwrite
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function TaskNoteEditor(props: TaskNoteEditorProps) {
  return (
    <OneWriteProvider store={reconcilerStore}>
      <TaskNoteFields {...props} />
    </OneWriteProvider>
  );
}
// --- SNIPPET:QUICKSTART_FRONTEND:END ---

afterEach(() => {
  reconcilerStore.clearScope("task:");
  cleanup();
});

describe("README Quick Start A & @onewrite/react minimal example", () => {
  it("debounces edits, serializes multi-column saves on the same row, and updates status summary", async () => {
    vi.useFakeTimers();
    try {
      let currentVersion = 1;
      const calls: Array<{ field: string; value: string; expectedVersion: number }> = [];

      render(
        <TaskNoteEditor
          taskId="42"
          serverTitle="Initial title"
          serverNote="Initial note"
          serverVersion={1}
          saveField={async ({ field, value, expectedVersion }) => {
            calls.push({ field, value, expectedVersion });
            currentVersion += 1;
            return { newVersion: currentVersion, savedValue: value.trim() };
          }}
        />
      );

      const titleInput = screen.getByLabelText("Task title") as HTMLInputElement;
      const noteInput = screen.getByLabelText("Task note") as HTMLTextAreaElement;

      act(() => {
        fireEvent.change(titleInput, { target: { value: "Updated title" } });
        fireEvent.change(noteInput, { target: { value: "Updated note" } });
      });

      expect(screen.getByText("Saving...")).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(450);
        for (let i = 0; i < 10; i++) {
          await Promise.resolve();
        }
      });

      expect(calls).toEqual([
        { field: "title", value: "Updated title", expectedVersion: 1 },
        { field: "note", value: "Updated note", expectedVersion: 2 },
      ]);
      expect(screen.getByText("All changes saved")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});
