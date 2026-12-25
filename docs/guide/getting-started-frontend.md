# Getting Started: Frontend Autosave & Grid Reconciler

> As of `@onewrite/reconciler@0.1.0` and `@onewrite/react@0.1.0`.

`@onewrite/reconciler` and `@onewrite/react` protect interactive inputs and data-grid cells from lost drafts during background refreshes, CJK IME composition interruptions, and multi-column row-version self-conflicts. They have **no runtime dependency on `@onewrite/core`** and work with any REST, GraphQL, tRPC, or Electron/Tauri IPC backend.

---

## 1. Installation

```bash
# pnpm
pnpm add @onewrite/reconciler @onewrite/react

# npm
npm install @onewrite/reconciler @onewrite/react

# yarn
yarn add @onewrite/reconciler @onewrite/react

# bun
bun add @onewrite/reconciler @onewrite/react
```

Peer dependencies for `@onewrite/react`:
- `react >= 18.0.0` (required; tested on React 18 and React 19 `<StrictMode>`)
- `@tanstack/react-query >= 5.0.0` (optional; only if you pair `createWatermarkedQueryFn` with TanStack Query)

---

## 2. Create a Store and Bind Inputs

Create a single `ReconcilerStore` for your application (or per workspace), wrap your subtree in `<OneWriteProvider>`, and spread `field.inputProps` onto native `<input>` or `<textarea>` elements:

```tsx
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
```

### What happens automatically

1. **Zero machines while clean**: Clean cells allocate no `FieldStateMachine` instances (`reconcilerStore.activeMachineCount === 0` across 5,000 mounted clean cells).
2. **Same-row multi-column serialization**: Both `title` and `note` share `entityKey: "task:42"`. If the user edits `title` (`v1`) and immediately tabs to `note` (`v1`), `EntityCoordinator` sends `title` first, receives `{ newVersion: 2 }`, advances `note`'s base version to `2`, and sends `note` with `expectedVersion: 2`.
3. **Cross-browser CJK IME protection**: During Chinese/Japanese/Korean composition (`compositionstart` through `compositionend`), debounce timers and background snapshot overwrites are paused across both Chromium (`input -> compositionend`) and WebKit/Safari (`compositionend -> input`) event orders.
4. **Deferred canonical formatting**: If `onSave` returns `{ newVersion: 2, savedValue: value.trim() }` while the user still has the input focused, `useSyncedField` sets `deferredCanonical = true` and waits until `onBlur` to snap the visible text, preventing mid-typing cursor jumps.

---

## 3. Three Backend Protocol Tiers (L1–L3)

You can adopt `@onewrite/reconciler` incrementally without rewriting your backend:

| Tier | Backend Requirement | Example `onSave` / Error Shape | Capabilities Unlocked |
| :--- | :--- | :--- | :--- |
| **L1: Unversioned** | Accept `{ value }` and return HTTP 200 | Pass `serverVersion={0}` and return `{ newVersion: 0 }` | Draft protection against polling/push overwrites, CJK IME freeze, `deferredCanonical` cursor stability, 5,000-cell flyweight pool, offscreen virtual-scroll survival. |
| **L2: Row Version** | Check `expectedVersion`; return new version or plain HTTP `409` | Return `{ newVersion: 6 }` or throw `{ status: 409 }` | Everything in L1, plus per-row `EntityCoordinator` FIFO version chaining across sibling columns and E1 silent version fast-forward when a neighbor column changes. Plain `409` settles into `error` without retrying. |
| **L3: Structured Conflict** | Attach current version and column value on version mismatch | Throw `{ code: "REVISION_CONFLICT", remoteVersion: 6, remoteValue: "server text" }` | Everything in L2, plus transparent in-flight auto-rebase (up to `defaultMaxConflictRebases = 3`) when another actor modified a sibling column, and 3-way (`base / local / remote`) conflict UI when the same column diverged. |

---

## 4. Monotonic Read Watermarks with TanStack Query v5

When pairing `@onewrite/react` with a backend that returns `ReadEnvelope<T>` (`{ epoch, seq, data }`) and emits `ChangeStreamPacket` events, use `createWatermarkedQueryFn` and `useStreamInvalidation` so slow out-of-order HTTP/IPC reads cannot overwrite fresher cached data:

```tsx
import { createWatermarkedQueryFn, useOneWriteContext, useStreamInvalidation } from "@onewrite/react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { ReadEnvelope } from "@onewrite/reconciler";

interface TaskDto {
  readonly id: string;
  readonly title: string;
  readonly version: number;
}

export function useTasksQuery(fetchTasksEnvelope: () => Promise<ReadEnvelope<readonly TaskDto[]>>) {
  const { watermark } = useOneWriteContext();
  const queryClient = useQueryClient();

  useStreamInvalidation({
    onResourceChanges: (changes) => {
      if (changes.some((c) => c.resource === "task")) {
        void queryClient.invalidateQueries({ queryKey: ["tasks"] });
      }
    },
    onFullResync: () => {
      void queryClient.invalidateQueries();
    },
  });

  return useQuery({
    queryKey: ["tasks"],
    queryFn: createWatermarkedQueryFn({
      watermark,
      queryKey: "tasks:list",
      watchedResources: ["task"],
      fetchEnvelope: fetchTasksEnvelope,
      onBackgroundRefetchNeeded: () => {
        setTimeout(() => {
          void queryClient.refetchQueries({ queryKey: ["tasks"] });
        }, 0);
      },
    }),
  });
}
```
