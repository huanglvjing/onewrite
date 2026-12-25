# Common Recipes

> As of `@onewrite/*` v0.1.0.

---

## 1. Cross-Parent `move` with Derived Counts and Parent Cache Invalidation

Read the authoritative previous parent from SQLite inside the transaction (never trust a client-supplied `fromFolderId`), update with an inline `AND version = ?` CAS check, and record a `move` fact. Both the old and new parent folders automatically appear in `facts` and post-commit `batch.affectedKeysOf(FolderRes)`:

```ts
const moveDoc = trackMutator(journal, {
  run: (p: { docId: string; toFolderId: string; expectedVer: number }) => {
    const current = tx
      .prepare("SELECT folder_id, version FROM docs WHERE tenant_id = ? AND id = ?")
      .get(actor.scopeId, p.docId) as { folder_id: string; version: number } | null | undefined;
    if (current == null) throw OneWriteError.notFound("doc", p.docId);
    if (Number(current.version) !== p.expectedVer) {
      throw OneWriteError.revisionConflict("doc", p.docId, {
        remoteVersion: Number(current.version),
        remoteValue: current.folder_id,
      });
    }
    if (current.folder_id === p.toFolderId) {
      return { changed: false as const, newVersion: Number(current.version) };
    }
    const nextVersion = Number(current.version) + 1;
    const res = tx
      .prepare("UPDATE docs SET folder_id = ?, version = ? WHERE tenant_id = ? AND id = ? AND version = ?")
      .run(p.toFolderId, nextVersion, actor.scopeId, p.docId, p.expectedVer);
    if (Number(res.changes) === 0) throw OneWriteError.revisionConflict("doc", p.docId);
    return { changed: true as const, fromFolderId: current.folder_id, newVersion: nextVersion };
  },
  record: ([p], res) =>
    res.changed
      ? {
          kind: "move",
          resource: DocRes,
          entityVersion: res.newVersion,
          from: { tenantId: actor.scopeId, folderId: res.fromFolderId, docId: p.docId },
          to: { tenantId: actor.scopeId, folderId: p.toFolderId, docId: p.docId },
        }
      : null,
});
```

---

## 2. Unlocked Async `prepare()` with Version Pinning (`prepCtx.pin`)

Because SQLite write transactions must remain strictly synchronous, perform slow external HTTP/file I/O inside `prepare()`. Pin any entity version your preparation depends on—OneWrite re-verifies `Resource.config.readVersion(tx, key)` as soon as `BEGIN IMMEDIATE` acquires the write lock:

```ts
const summarizeDocWithLlm = defineAction<AppEnv>()({
  access: { roles: ["member", "admin"] },
  input: z.object({
    folderId: z.string(),
    docId: z.string(),
    expectedVer: z.number().int(),
    rawText: z.string(),
  }),
  prepare: async (prepCtx, input) => {
    prepCtx.pin(
      DocRes,
      { tenantId: prepCtx.actor.scopeId, folderId: input.folderId, docId: input.docId },
      input.expectedVer
    );
    const resp = await fetch("https://api.example.com/summarize", {
      method: "POST",
      body: JSON.stringify({ text: input.rawText }),
      signal: prepCtx.signal,
    });
    const json = (await resp.json()) as { summary: string };
    return json.summary;
  },
  run: (ctx, input, summary) =>
    ctx.mutators.docs.saveSummary({ docId: input.docId, summary }),
});
```

> Note: Actions that define `prepare` are marked `THasPrepare = true` at the type level and cannot be called inside `ctx.invoke(...)`.

---

## 3. Partial Rollback (`ctx.checkpoint`) & External Cleanup (`ctx.onRollback`)

Use `ctx.checkpoint` during batch imports to isolate per-row failures into SQLite `SAVEPOINT` frames without aborting valid rows, and use `ctx.onRollback` to clean up external side effects if a savepoint or root transaction rolls back:

```ts
const batchImport = defineAction<AppEnv>()({
  access: { roles: ["admin"] },
  input: z.object({ items: z.array(z.object({ id: z.string(), title: z.string() })) }),
  run: (ctx, input) => {
    const imported: string[] = [];
    const failed: string[] = [];

    for (const item of input.items) {
      try {
        ctx.checkpoint((subCtx) => {
          subCtx.onRollback(() => {
            // Runs in LIFO order only if this savepoint (or the outer transaction) rolls back
          });
          subCtx.mutators.docs.create({ docId: item.id, folderId: "inbox", title: item.title });
          imported.push(item.id);
        });
      } catch {
        failed.push(item.id);
      }
    }
    return { imported, failed };
  },
});
```

---

## 4. Multi-Tenant Stream Filtering & Reconnect Catch-Up

Always filter `subscribe` and `getChangesSince` by the authenticated client's `scopeId` before forwarding packets over IPC, SSE, or WebSocket:

```ts
// Live subscription scoped to a single workspace/tenant
const unsubscribe = ow.subscribe(
  (packet) => {
    sendToClient(packet);
  },
  { scopeId: clientActor.scopeId }
);

// Reconnect catch-up from the 512-slot RingBuffer
const catchup = ow.getChangesSince(clientLastEpoch, clientLastSeq, {
  scopeId: clientActor.scopeId,
});
if (catchup.status === "resync_required") {
  sendFullResyncSignal(catchup.currentEpoch, catchup.currentSeq);
} else {
  for (const packet of catchup.packets) {
    sendToClient(packet);
  }
}
```

---

## 5. Unsaved Changes Route Guard & Scope Cleanup

In virtualized tables, dirty or errored cells remain alive in `ReconcilerStore` even after scrolling out of the DOM. Use `useUnsavedGuard` to block accidental navigation and `clearScope` when closing a project tab:

```tsx
import { useUnsavedGuard } from "@onewrite/react";

export function WorkspaceCloseButton({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const guard = useUnsavedGuard({
    prefix: `project:${projectId}:`,
    blockWindowUnload: true,
  });

  const handleClose = () => {
    if (guard.hasUnsavedChanges) {
      const pending = guard.getPendingEntries();
      const confirmed = window.confirm(`Discard ${String(pending.length)} unsaved field(s)?`);
      if (!confirmed) return;
      guard.clearScope();
    }
    onClose();
  };

  return <button type="button" onClick={handleClose}>Close workspace</button>;
}
```

---

## 6. Enforcing Write Boundaries in ESLint (`createOneWriteBoundaryRule`)

Prevent application handlers or AI coding agents from importing raw SQLite drivers or calling `db.prepare()` / `db.exec()` outside mutator files:

```js
// eslint.config.mjs
import { createOneWriteBoundaryRule } from "@onewrite/testing";

export default [
  {
    files: ["src/**/*.{ts,tsx}"],
    plugins: {
      onewrite: {
        rules: {
          "no-raw-db-writes": createOneWriteBoundaryRule({
            allowedFilePatterns: ["mutators.ts", "/mutators/", "/migrations/", ".test.ts"],
            restrictedImports: ["node:sqlite", "better-sqlite3", "bun:sqlite"],
            restrictedWriteMethods: ["exec", "prepare"],
          }),
        },
      },
    },
    rules: {
      "onewrite/no-raw-db-writes": "error",
    },
  },
];
```
