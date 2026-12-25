# Core Concepts

> As of `@onewrite/*` v0.1.0.

OneWrite separates **write-side Unit-of-Work orchestration** (`@onewrite/core`, `@onewrite/sqlite`, `@onewrite/testing`) from **read-side draft reconciliation** (`@onewrite/reconciler`, `@onewrite/react`). The two halves share no runtime dependency and communicate over plain JSON structures (`ChangeStreamPacket`, `ReadEnvelope`, and `entityVersion`).

---

## 1. Write-Side Execution Lifecycle

Every `await ow.actions[actionName](rawInput, meta)` call executes in a fixed order:

1. **System state gate**: Rejects calls immediately when the instance is `draining`, `maintenance`, or `readonly` (`DRAINING`, `MAINTENANCE_MODE`, `READONLY_MODE`).
2. **Operation key & raw payload hash**: Enforces `requireOperationKey` when configured, and computes a deterministic streaming hash (`payloadHash`) over the raw unparsed input (supporting `BigInt`, `Date`, `Uint8Array`, and insertion-order-independent `Map`/`Set` while rejecting circular references with `VALIDATION_ERROR`).
3. **Input validation**: Runs `StandardSchemaV1` (`~standard.validate`). Schema failures throw `VALIDATION_ERROR`.
4. **Fail-closed authorization & guards**: Evaluates mandatory `access` (`"public"`, `"authenticated"`, `{ roles }`, or predicate `({ actor, input }) => boolean`) followed by global `GuardRule` checks. Unauthorized callers receive `FORBIDDEN` before touching idempotency or storage.
5. **Tenant-scoped idempotency lookup & Singleflight**: Deduplicates concurrent or retried calls sharing `${scopeId}::${actionName}::${operationKey}`. If a prior transaction committed with `effectsDone === false`, OneWrite repairs the pending `immediate` effects without re-running SQL mutations.
6. **Optional unlocked `prepare(prepCtx, input)`**: Runs asynchronous external I/O outside the SQLite write lock with timeout `AbortSignal` (`PREPARE_TIMEOUT`) and optional `prepCtx.pin(Resource, key, expectedVersion)` optimistic version pinning.
7. **Synchronous SQLite transaction (`BEGIN IMMEDIATE ... COMMIT`)**:
   - Re-checks `idempotencyStore.findInTx` and verifies any pinned versions (`REVISION_CONFLICT`).
   - Instantiates `ctx.mutators` bound to `(tx, journal, actor)`—`ActionContext` intentionally omits raw `tx`.
   - Runs `Action.run(ctx, input, prepared)`, supporting nested synchronous `ctx.invoke(subAction, subInput)` and `ctx.checkpoint(fn)` backed by SQLite `SAVEPOINT` and an `O(1)` Copy-on-Write Undo-Log stack.
   - Runs four-phase `AtomicRule` hooks in deterministic topological order (`Kahn` sort breaking ties by `rule.id` lexicographical order):
     1. `derive` (bounded by `maxCascadeDepth`, restricted to declared `emits` whitelist)
     2. `version` (aggregate parent version bumps via `recordVersion`)
     3. `audit` (reads full `ExactFactView` including `detail`)
     4. `outbox` (transactional outbox persistence)
   - Saves the idempotency record in-transaction (`saveInTx`) and invokes `observer.onBeforeCommit(tx, exactFacts)`.
   - Executes `COMMIT`. (On rollback, runs registered `ctx.onRollback` compensations in isolated LIFO cabins, reports compensation failures to `observer.onRollbackError`, and always rethrows the original business error.)
8. **Post-commit dual-channel dispatch**:
   - Advances `seq` and appends a `CommittedChangeBatch` (with `detail` stripped and scopes exceeding `64` keys folded into `WILDCARD`) into the `512`-slot `RingBuffer`.
   - Awaits `immediate` `EffectRule` hooks (such as cache invalidation), marks `effectsDone`, and returns `MutationReceipt`.
   - Schedules `coalesced` `EffectRule` hooks and per-`scopeId` `ow.subscribe` stream packets (leading `0ms` delivery followed by a `16ms` cooldown window), isolating each subscriber in its own fault cabin (`observer.onSubscriberError`).

---

## 2. The 4×4 Closed Fact-Folding Algebra

Within a single transaction, `FactJournal` folds multiple mutations to the same immutable `serializeKey(key)` into a net transition `(op, initialKey -> key)`. Invalid sequences throw `INVALID_FACT_TRANSITION` immediately:

| Existing Net State | + `create(K_new)` | + `update(K_new)` | + `move(K_from -> K_to)` | + `delete(K_del)` |
| :--- | :--- | :--- | :--- | :--- |
| **None** | `create(K_new -> K_new)` | `update(K_new -> K_new)` | `update(K_from -> K_to)` | `delete(K_del -> K_del)` |
| **`create(K0 -> K1)`** | Throws `INVALID_FACT_TRANSITION` | `create(K_new -> K_new)` | `create(K_to -> K_to)` (old parent never committed) | Cancels to **None** (no-op) |
| **`update(K0 -> K1)`** | Throws `INVALID_FACT_TRANSITION` | `update(K0 -> K_new)` | `update(K0 -> K_to)` (transient middle parent skipped) | `delete(K0 -> K0)` (invalidates original parent `K0`) |
| **`delete(K0 -> K0)`** | `update(K0 -> K_new)` (`REPLACE` / upsert) | Throws `INVALID_FACT_TRANSITION` | Throws `INVALID_FACT_TRANSITION` | Throws `INVALID_FACT_TRANSITION` |

---

## 3. Dual-Layer Ledger Separation

| Layer | Consumer | Contents & Memory Profile |
| :--- | :--- | :--- |
| **`ExactFactView`** (In-Transaction) | `AtomicRule` (`derive`, `version`, `audit`, `outbox`) & `onBeforeCommit` | Preserves every individual primary key and optional `detail` payload regardless of the `64`-key broadcast threshold. Guarded per resource by `maxExactFactsPerTx` (`10,000`) unless all watching `AtomicRule` definitions set `allowBulkSummary: true`. |
| **`CommittedChangeBatch`** (Post-Commit) | `EffectRule`, `RingBuffer`, `ow.subscribe`, `ow.getChangesSince` | Strips `detail` payloads so large row objects never linger in the `512`-slot `RingBuffer`, and folds parent scopes exceeding `coalesceThreshold` (`64`) into compact `wildcard` entries. |

---

## 4. Read-Side Entity Coordination & Field State Machine

When a table stores optimistic lock versions at the **row** level (`row.version`), independent cell hooks would normally race against each other: saving `title` (`v5 -> v6`) would cause an immediately subsequent save on `note` (`expectedVersion: 5`) to fail with a self-inflicted `REVISION_CONFLICT`.

`@onewrite/reconciler` solves this with a two-level flyweight architecture:

1. **`ReconcilerStore` flyweight pool**: Separates `listenersMap` from `machinesMap`. Clean cells hold zero state-machine instances (`getFieldSnapshot` returns `null`). A machine is instantiated lazily on first edit, focus, or IME composition and garbage-collected once clean, blurred, and idle.
2. **`EntityCoordinator` per-row FIFO queue**: All fields sharing an `entityKey` (e.g., `"task:42"`) share a single sequential save channel. When `title` finishes saving and returns `{ newVersion: 6 }`, the coordinator immediately advances sibling fields on `"task:42"` from base version `5` to `6` before dequeuing `note`.
3. **Sibling-column fast-forward & bounded auto-rebase**:
   - **While dirty (E1)**: If a background push arrives with `serverVersion: 6` and `serverValue === baseValue` (another column on the row changed, not this column), the field silently fast-forwards `baseVersion` to `6` without disturbing the user's draft or debounce timer.
   - **While in-flight (E7)**: If an in-flight save hits `REVISION_CONFLICT` with `{ remoteVersion: 6, remoteValue }` where `remoteValue` still equals the `sentBaseValue`, the field transparently rebases onto `6` and re-queues (up to `defaultMaxConflictRebases = 3`; exceeding the cap settles into `error` rather than looping indefinitely).

---

## 5. Glossary

| Term | Package | Definition |
| :--- | :--- | :--- |
| `ResourceDescriptor` | `@onewrite/core` | Metadata describing an entity type, its immutable `serializeKey`, optional `readVersion`, `belongsTo` parent edges, and `cascadesTo` targets. |
| `Mutator` (`trackMutator`) | `@onewrite/core` | Synchronous repository method that executes a storage write (`run`) and records net `touch` or `move` facts (`record`) into `FactJournal`. |
| `Action` (`defineAction`) | `@onewrite/core` | Controlled write entry point combining mandatory `access`, `StandardSchemaV1` validation, optional async `prepare`, and synchronous `run`. |
| `ActionContext` | `@onewrite/core` | Restricted capability object `{ mutators, actor, invoke, checkpoint, onRollback }` passed to `Action.run` (never exposes raw `tx`). |
| `AtomicRule` | `@onewrite/core` | Synchronous in-transaction rule running in phase `derive`, `version`, `audit`, or `outbox` before `COMMIT`. |
| `EffectRule` | `@onewrite/core` | Post-commit rule delivered either `immediate` (awaited before returning `MutationReceipt`) or `coalesced` (batched over a `16ms` window). |
| `GuardRule` | `@onewrite/core` | Global pre-transaction policy check evaluated right after `AccessPolicy`. |
| `MutationReceipt` | `@onewrite/core` | Return envelope `{ data, epoch, seq, entityVersions, idempotentReplay, effectWarnings, trace }`. |
| `epoch` / `seq` | `@onewrite/core`, `@onewrite/reconciler` | Process-instance UUID (`epoch`) paired with a monotonically increasing commit counter (`seq`) used to detect restarts and order snapshots. |
| `ReadEnvelope` | `@onewrite/core`, `@onewrite/reconciler` | Snapshot wrapper `{ epoch, seq, data }` sampled atomically via synchronous `ow.readEnvelope(readFn)`. |
| `ChangeStreamPacket` | `@onewrite/core`, `@onewrite/reconciler` | JSON wire notification `{ epoch, scopeId, fromSeq, toSeq, changes }` emitted after commit. |
| `ReconcilerStore` | `@onewrite/reconciler` | External store holding lazy `FieldStateMachine` instances, `EntityCoordinator` queues, and memoized `getSummary(prefix)` counts. |
| `EntityCoordinator` | `@onewrite/reconciler` | Per-`entityKey` FIFO serializer that chains `newVersion` across sibling fields on the same entity. |
| `deferredCanonical` | `@onewrite/reconciler` | Flag deferring server-normalized text (such as `trim()`) until `blur()` so active cursors do not jump to the end of the input. |
| `WatermarkTracker` | `@onewrite/reconciler` | Monotonic read guard comparing incoming `ReadEnvelope.seq` against the currently rendered `cachedSeq` while accepting cold-cache reads. |
