# Comparison with Alternative Approaches

> As of `@onewrite/*` v0.1.0.

OneWrite occupies a specific architectural layer: **application-level synchronous Unit-of-Work orchestration for SQLite** on the write side, and **input/cell-level optimistic draft reconciliation** on the read side. The tables below compare OneWrite objectively with neighboring tools so you can pick the right tool—or combine them.

---

## 1. Write-Side Alternatives

| Approach | Where It Excels | Trade-offs for Application Write Pipelines | How OneWrite Differs / Combines |
| :--- | :--- | :--- | :--- |
| **CDC / WAL Streaming**<br>(Debezium, ElectricSQL, Supabase Realtime, `LISTEN/NOTIFY`) | Captures every storage-level write, including ad-hoc SQL scripts and external database tools. | Asynchronous post-commit delivery: cannot `await` cache invalidation before returning an RPC response, cannot abort/roll back a transaction on domain rule failure, and lacks application context (`actor`, `operationKey`, `ExecutionMode`). | OneWrite runs pre-lock auth/idempotency, synchronous in-transaction `derive / version / audit / outbox` rules, and awaited `immediate` cache invalidation. You can write to an `outbox` table in an OneWrite `AtomicRule` and let CDC stream that table downstream. |
| **Native SQL Triggers** | Executes atomically inside the database engine with direct access to physical `OLD.*` and `NEW.*` columns. | Cross-table domain logic is hard to type-check and maintain in raw SQL, and SQL triggers cannot safely dispatch post-commit HTTP/Redis/IPC effects. | OneWrite expresses domain derivations in typed TypeScript `AtomicRule` definitions, while `@onewrite/testing` uses automatic SQLite `TEMP TRIGGER` listeners in tests to verify `mutators` against physical `OLD/NEW` row changes. |
| **ORM Query Hooks / Extensions**<br>(Prisma `$extends`, Drizzle query wrappers) | Lightweight TypeScript integration close to existing model definitions. | Intercepts **individual statements** rather than the **Unit-of-Work commit boundary**: firing notifications per statement risks phantom broadcasts on subsequent rollback and cannot fold `create + move` or `move(A -> B -> C)` across a multi-step transaction. | Keep your SQLite queries or Drizzle statements inside `trackMutator`, and let `@onewrite/core` fold facts across the entire transaction and dispatch effects only after `COMMIT`. |

---

## 2. Read-Side & Sync Engine Alternatives

| Approach | Where It Excels | Trade-offs for Editable Forms & Data Grids | How OneWrite Differs / Combines |
| :--- | :--- | :--- | :--- |
| **TanStack Query / SWR Optimistic Updates** | Battle-tested server-cache lifecycle, deduplication, pagination, and background refetching. | Naive controlled inputs (`value={query.data.note}`) overwrite active typing or uncommitted CJK IME composition when background queries settle; concurrent per-cell mutations on the same row still race on row-level `expectedVersion`. | **Complementary**: keep TanStack Query for list/detail fetching, wrap `queryFn` with `createWatermarkedQueryFn` to drop stale out-of-order responses, and bind editable inputs with `useSyncedField`. |
| **Full Local-First Sync Engines**<br>(Rocicorp Zero, LiveStore, PowerSync) | Instant local queries, offline read/write persistence, and full client-side replica synchronization. | Requires adopting their sync server, replication schema, or event-sourcing storage model across your stack. | `@onewrite/reconciler` (`5.03 kB` gzipped) requires zero sync infrastructure and drops onto existing REST, GraphQL, or IPC endpoints via L1/L2/L3 `onSave` callbacks. If you need multi-day offline replicas, choose a full local-first sync engine instead. |
| **CRDT Libraries**<br>(Yjs, Loro, Automerge) | Real-time character-level collaborative rich-text editing and conflict-free offline branch merging. | Adds CRDT document state/history overhead when you only need structured form fields or data-grid cells backed by relational columns. | Use Yjs/Loro for collaborative rich-text documents; use `@onewrite/reconciler` for structured table cells, metadata fields, and row-versioned forms. |
