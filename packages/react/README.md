<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/logo-light.svg" alt="OneWrite logo" width="240" />
</p>

# `@onewrite/react`

React 18/19 bindings for @onewrite/reconciler with cross-browser IME protection and monotonic query watermarks.

[![npm version](https://img.shields.io/npm/v/@onewrite/react?color=059669)](https://www.npmjs.com/package/@onewrite/react)
[![react peer](https://img.shields.io/badge/react-%3E%3D18.0.0-059669)](https://github.com/huanglvjing/onewrite/tree/main/packages/react)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/huanglvjing/onewrite/blob/main/LICENSE)

Part of **[OneWrite](https://github.com/huanglvjing/onewrite)** (read-side React view bindings). Wraps [`@onewrite/reconciler`](https://www.npmjs.com/package/@onewrite/reconciler) with `useSyncExternalStore` hooks that work with any REST, GraphQL, tRPC, or IPC backend.

---

## Architecture Context

<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/architecture-light.svg" alt="OneWrite architecture showing @onewrite/react binding React components to @onewrite/reconciler" width="760" />
</p>

`@onewrite/react` connects React inputs and tables to `ReconcilerStore` and `WatermarkTracker`: clean cells allocate zero state machines, active drafts survive background query refreshes and CJK IME composition across Chromium and WebKit, and top-bar status badges only re-render when aggregate dirty/saving/conflict counts transition.

---

## Installation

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

### Peer Dependencies

- `react`: `>= 18.0.0` (required; tested with React 18 and React 19 `<StrictMode>`)
- `@tanstack/react-query`: `>= 5.0.0` (**optional**; not imported by `@onewrite/react`, supported directly via `createWatermarkedQueryFn` and `useStreamInvalidation`)

---

## Minimal Example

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

---

## TanStack Query v5 Integration

Combine `useStreamInvalidation` and `createWatermarkedQueryFn` so out-of-order HTTP/IPC responses never overwrite fresher cached snapshots and cold-cache initial loads never return `undefined`:

```tsx
import { createWatermarkedQueryFn, useOneWriteContext, useStreamInvalidation } from "@onewrite/react";
import type { ReadEnvelope } from "@onewrite/reconciler";
import { useQuery, useQueryClient } from "@tanstack/react-query";

export function useWorkspaceDocs(fetchDocs: () => Promise<ReadEnvelope<readonly { id: string; title: string }[]>>) {
  const { watermark } = useOneWriteContext();
  const queryClient = useQueryClient();

  useStreamInvalidation({
    onResourceChanges: (changes) => {
      if (changes.some((c) => c.resource === "doc")) {
        void queryClient.invalidateQueries({ queryKey: ["docs"] });
      }
    },
    onFullResync: () => {
      void queryClient.invalidateQueries();
    },
  });

  return useQuery({
    queryKey: ["docs"],
    queryFn: createWatermarkedQueryFn({
      watermark,
      queryKey: "docs:list",
      watchedResources: ["doc"],
      fetchEnvelope: fetchDocs,
      onBackgroundRefetchNeeded: () => {
        setTimeout(() => void queryClient.refetchQueries({ queryKey: ["docs"] }), 0);
      },
    }),
  });
}
```

---

## API Overview

| Export | Kind | Description |
| :--- | :--- | :--- |
| `OneWriteProvider` | Component | Context provider accepting optional `store` (`ReconcilerStore`) and `watermark` (`WatermarkTracker`). |
| `useOneWriteContext()` | Hook | Access `{ store, watermark }` from the nearest `OneWriteProvider`. |
| `useSyncedField(options)` | Hook | Bind an editable field or grid cell; returns `{ value, isDirty, isSaving, validationError, conflict, error, inputProps, setValue, flush, acceptRemote, forceOverwrite, resolveConflict }`. |
| `useReconcilerSummary(prefix?)` | Hook | Subscribe to memoized `{ dirtyCount, inflightCount, errorCount, conflictCount }` counts. |
| `useUnsavedGuard(options?)` | Hook | Track `hasUnsavedChanges`, `getPendingEntries()`, `clearScope()`, and optional `beforeunload` blocking. |
| `useStreamInvalidation(callbacks)` | Hook | Run `onResourceChanges` and `onFullResync` callbacks whenever `WatermarkTracker` processes stream packets. |
| `createWatermarkedQueryFn(options)` | Function | Wrap an async `ReadEnvelope<T>` fetcher with monotonic `cachedSeq` comparison. |

## Field Options & Defaults (`UseSyncedFieldOptions`)

Field-level timing and retry options inherit from `ReconcilerStore` (`defaultDebounceMs: 800`, `defaultMaxConflictRebases: 3`, `defaultMaxRetries: 3`, `defaultRetryBaseMs: 500`, `defaultRetryMaxMs: 8_000`, `defaultConflictStrategy: "keep-local-and-flag"`), and can be overridden per field via `debounceMs`, `maxWaitMs`, `flushOnBlur` (`false`), `conflictStrategy`, `isEqual` (`Object.is`), `validate`, and `isRetryableError`.

## Links

- [Main Repository](https://github.com/huanglvjing/onewrite#readme)
- [Frontend Getting Started Guide](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/getting-started-frontend.md)
- [Interactive 5,000-Cell Vite Demo (`examples/virtual-grid-board`)](https://github.com/huanglvjing/onewrite/tree/main/examples/virtual-grid-board)
