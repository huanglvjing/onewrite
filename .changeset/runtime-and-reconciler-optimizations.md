---
"@onewrite/core": patch
"@onewrite/sqlite": patch
"@onewrite/reconciler": patch
"@onewrite/react": patch
"@onewrite/testing": patch
---

Runtime memory, hot-path performance, row-level batch patch coalescing, and tooling guard upgrades:

- `@onewrite/core`: Automatically evict idle per-tenant `BatchCoalescer` instances after cooldown settles, and precompile per-`ExecutionMode` rule lookup plans at `createOneWrite` startup to eliminate per-write `Set` allocations and rule scans.
- `@onewrite/sqlite`: Precompile and cache all 5 idempotency SQLite prepared statements per database connection (`WeakMap`) and add optional `expiredCleanupInterval` for amortized TTL pruning.
- `@onewrite/reconciler`: Add optional row-level multi-column batch patch coalescing (`onSaveEntityPatch`) with per-field `remoteValues` conflict projection, fault-isolated `ReconcilerObserver` (`onConflict`, `onSaveError`), `inspectActiveFields()` diagnostics, and `detachFieldView()` lifecycle cleanup.
- `@onewrite/react`: Short-circuit `syncServerSnapshot` effects on clean uninstantiated fields and automatically detach/flush previous field state (including mid-IME unmounts) when `entityKey` changes dynamically without a React `key` prop.
- `@onewrite/testing`: Extend `createOneWriteBoundaryRule` with configurable `restrictedObjects` and recursive member-chain detection (e.g. `this.db.prepare()`, `app.ctx.sqlite.exec()`).
- Packaging: Expose `"./package.json"` in `exports` across all `@onewrite/*` packages.
