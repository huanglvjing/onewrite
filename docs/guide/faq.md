# Frequently Asked Questions (FAQ)

> As of `@onewrite/*` v0.1.0.

---

### Can I use `@onewrite/reconciler` without `@onewrite/core`?

Yes. `@onewrite/reconciler` and `@onewrite/react` have zero dependencies on `@onewrite/core` or SQLite. You can install them in any React 18/19 frontend talking to REST, GraphQL, tRPC, Next.js route handlers, or Electron/Tauri IPC. See [Getting Started: Frontend](./getting-started-frontend.md) for the L1/L2/L3 backend protocol tiers.

### Does OneWrite support Postgres or Prisma?

Not on the write side in v0.x/v1. `@onewrite/core` v0.1.0 intentionally implements only synchronous transactions (`SyncUnitOfWorkDriver`) verified against real SQLite engines (`node:sqlite`, `better-sqlite3`, `bun:sqlite`). Asynchronous drivers (Postgres, PGlite, Kysely, Prisma v7.5+) are deferred to a future release rather than shipping unverified mock-only branches. On the frontend, `@onewrite/reconciler` and `@onewrite/react` already work with Postgres/Prisma backends over HTTP/RPC.

### Can I run `@onewrite/core` on multiple server instances or serverless functions?

No. `@onewrite/core` keeps monotonic `seq`, the `512`-slot `RingBuffer`, `Singleflight` locks, and `16ms` `coalesced` timers in single-process memory. In multi-pod clusters (PM2 cluster, Kubernetes replicas) those states are not shared across processes, and in serverless environments (AWS Lambda, Vercel Functions) container freeze after returning an HTTP response can drop pending `16ms` coalesced callbacks. Use `@onewrite/core` in single-process runtimes: Electron/Tauri main processes, CLI/Agent daemons, or single-instance Node.js/Bun servers.

### Why are transactions synchronous?

Local SQLite runs in-process. Allowing `await` inside `BEGIN IMMEDIATE ... COMMIT` holds the single SQLite writer lock open across arbitrary network or timer delays, stalling all other writes and causing `SQLITE_BUSY` timeouts. OneWrite keeps external async I/O outside the lock—before the lock in `prepare()` (with `prepCtx.pin()` version checks) and after `COMMIT` in `EffectRule`—so the locked SQLite phase finishes in microseconds.

### How does OneWrite handle Chinese, Japanese, and Korean (CJK) IME input?

`useSyncedField` listens to `onCompositionStart`, `onChange`, and `onCompositionEnd` via `inputProps`. When composition starts, the field enters `isComposing = true`, cancelling active debounce and retry timers and blocking incoming server snapshots from overwriting the uncommitted IME text. Because Chromium fires `input -> compositionend` while WebKit/Safari fires `compositionend -> input`, `inputProps` reads `e.currentTarget.value` on both events so both browser engines converge to the same final string and a single debounce cycle.

### Why don't edits to two cells on the same table row trigger optimistic lock conflicts with each other?

In `ReconcilerStore`, all `useSyncedField` hooks sharing an `entityKey` (such as `"task:42"`) register with a shared `EntityCoordinator`. If the user edits `title` (`v5`) and immediately edits `note` (`v5`), the coordinator sends `title` first, receives `{ newVersion: 6 }`, advances `note`'s base version to `6`, and then sends `note` with `expectedVersion: 6`. If another actor updates a third column (`priority`) in the background (`v6`), `note` sees `remoteValue === baseValue` and silently fast-forwards or auto-rebases its base version without showing a false conflict dialog.

### What happens if my cache invalidation (`EffectRule`) fails after SQLite commits?

It depends on `delivery`:
- `delivery: { mode: "immediate", onFailure: "warn" }` (default): retries up to `defaultEffectMaxRetries` (`2`), reports to `observer.onEffectError`, and returns `MutationReceipt` with `effectWarnings` populated.
- `delivery: { mode: "immediate", onFailure: "throw" }`: when called with `meta.operationKey`, retries and then throws `OneWriteError` with `code: "EFFECT_EXECUTION_FAILED"` and `committed: true`, leaving `effects_done = 0` in the idempotency table. When the caller retries with the **same `operationKey`**, OneWrite skips SQL mutations and re-runs only the uncompleted `immediate` effects. (If called without `operationKey`, it degrades to `effectWarnings` rather than risking duplicate non-idempotent writes.)

### How do I prevent cross-tenant data access and stream leaks?

1. Every `defineAction` requires an explicit `access` policy (verified by `verifyActionCatalog`).
2. `createMutators(tx, journal, actor)` receives the authenticated `actor`, so SQL `WHERE tenant_id = ?` clauses bind `actor.scopeId` directly rather than trusting client input.
3. Idempotency keys are namespaced as `${scopeId}::${actionName}::${operationKey}`.
4. Post-commit `ChangeStreamPacket` carries `scopeId`, coalesces per `scopeId`, and supports `ow.subscribe(fn, { scopeId })` and `ow.getChangesSince(epoch, afterSeq, { scopeId })`.

### Is OneWrite an ORM? Can I use it with Drizzle?

OneWrite is not an ORM or query builder. Inside `trackMutator`, you write your own SQL (`node:sqlite`, `better-sqlite3`, `bun:sqlite`) or synchronous Drizzle SQLite queries. OneWrite wraps the Unit-of-Work boundary, fact folding, in-transaction rules, idempotency, and post-commit effects around your queries.

### How big are the packages?

Measured with `pnpm size` (`size-limit`, minified + gzipped, zero external dependencies, as of `v0.1.0`):
- `@onewrite/core`: **10.86 kB** (budget `< 12 kB`)
- `@onewrite/reconciler`: **5.03 kB** (budget `< 6 kB`)

### How does `@onewrite/reconciler` compare to TanStack Query optimistic updates?

They solve complementary layers and work well together. TanStack Query manages server-cache fetching, pagination, and query invalidation (`useQuery` / `invalidateQueries`). `@onewrite/reconciler` sits between the DOM `<input>` and your save mutation: it handles keystroke debouncing, CJK IME composition freezes, `deferredCanonical` cursor preservation on `trim()`, per-row multi-column `EntityCoordinator` version chaining, offscreen virtual-scroll draft survival, and `createWatermarkedQueryFn` monotonic read protection so a slow `useQuery` response cannot roll back newer rendered data.

### Is OneWrite production ready?

OneWrite is currently **experimental (`v0.1.0`)**, and public APIs may evolve before `1.0`. The current codebase passes 64 automated unit, property (`fast-check`), type (`types.test-d.ts`), and physical SQLite trigger reconciliation tests (`96.59%` statement coverage, `91.61%` branch coverage) across Node.js and Bun, plus Chromium live browser verification on `examples/virtual-grid-board`. Cross-browser manual testing on real macOS/iOS Safari (`WKWebView`) is still recommended before shipping CJK-heavy forms to production.
