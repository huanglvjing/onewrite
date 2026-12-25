# Error Codes Reference

> As of `@onewrite/*` v0.1.0. Source of truth: `packages/core/src/errors.ts`, `packages/testing/src/sqlite-auditor.ts`, and `packages/reconciler/src/config.ts`.

Use `OneWriteError.is(err)` instead of `err instanceof OneWriteError`. `OneWriteError.is(err)` checks `Symbol.for("@onewrite/error")` and validated error codes so detection works across realm or bundle boundaries.

---

## 1. `OneWriteError.Code` (`@onewrite/core` — 18 Codes)

| Code | When Thrown | Extra Properties on `OneWriteError` | Typical Resolution |
| :--- | :--- | :--- | :--- |
| `INVALID_CONFIG` | Invalid `limits`, unsafe SQL identifier, failed WAL check (`enforceWalMode: true`), or invalid `verifyActionCatalog` check at startup/test time. | — | Fix configuration options or table/savepoint identifiers before startup. |
| `CYCLE_DETECTED` | Resource `belongsTo` / `cascadesTo` graph or `AtomicRule` dependency graph contains a cycle at `createOneWrite` initialization. | — | Break circular `derive` `emits -> watch` or `after` dependencies; use `watchAspects` and `emits.aspects` for multi-step same-resource derivations. |
| `CASCADE_DEPTH_EXCEEDED` | In-transaction `derive` rules still have matching downstream `derive` rules pending after `limits.maxCascadeDepth` rounds (default `4`, max `16`). | — | Transaction rolls back automatically. Flatten the derivation chain or raise `limits.maxCascadeDepth` (up to `16`). |
| `INVALID_FACT_TRANSITION` | A mutator recorded an illegal sequence on the same key in one transaction (e.g., `create -> create`, `update -> create`, `delete -> update/move/delete`, or `move` changing `serializeKey`). | — | Fix `trackMutator.record` so recorded operations match actual row lifecycle transitions. |
| `NESTED_PREPARE_FORBIDDEN` | `ctx.invoke(subAction, input)` was called at runtime with a `subAction` that defines an async `prepare` hook. | — | Only invoke synchronous actions (`THasPrepare = false`) inside `ctx.invoke`; run async preparation in the outer root action. |
| `READONLY_MODE` | An action was invoked while `ow.setSystemState("readonly")` is active. | — | Reject or queue writes in the UI until `ow.setSystemState("normal")` is restored. |
| `MAINTENANCE_MODE` | An action was invoked while `ow.setSystemState("maintenance")` is active. | — | Show maintenance banner; retry after maintenance completes. |
| `DRAINING` | An action was invoked after `ow.drain()` started graceful shutdown. | — | Do not dispatch new writes during process shutdown. |
| `VALIDATION_ERROR` | `StandardSchemaV1` input validation failed, `requireOperationKey: true` was missing `meta.operationKey`, or `payloadHash` encountered a circular reference. | — | Fix caller payload shape or provide a non-empty `meta.operationKey`. |
| `FORBIDDEN` | Fail-closed `AccessPolicy` returned `false` / rejected anonymous `actor.id === null` / role mismatch, or a `GuardRule` rejected the request. | — | Authenticate the caller or pass an authorized `actor` with matching `role` and `scopeId`. |
| `NOT_FOUND` | Thrown by `OneWriteError.notFound(resource, key)` when a target row does not exist. | — | Refresh client list state or handle missing resource (404). |
| `PREPARE_TIMEOUT` | Async `prepare()` exceeded `limits.defaultPrepareTimeoutMs` (default `30_000` ms) or caller `meta.signal` aborted. | — | Check upstream API latency or pass a custom `limits.defaultPrepareTimeoutMs`. |
| `REVISION_CONFLICT` | Optimistic lock mismatch during `prepCtx.pin` verification or inside a mutator (`OneWriteError.revisionConflict`). | `remoteVersion?: number`, `remoteValue?: unknown` | Return `{ code: "REVISION_CONFLICT", remoteVersion, remoteValue }` to `@onewrite/reconciler` for automatic sibling-column rebase or 3-way conflict resolution. |
| `IDEMPOTENCY_PAYLOAD_MISMATCH` | Reused `(scopeId, actionName, operationKey)` with a different raw input payload hash before TTL expiry. | — | Generate a unique `operationKey` per distinct logical user mutation. |
| `SYNC_TX_ASYNC_FORBIDDEN` | `Action.run`, `trackMutator`, `AtomicRule`, `AccessPolicy`, `GuardRule`, `onBeforeCommit`, or `ow.readEnvelope` returned a Promise/Thenable inside a synchronous boundary. | — | Move async external I/O to `prepare()` (before lock) or `EffectRule` (after commit). |
| `UNDECLARED_DERIVE_EMIT` | A `phase: "derive"` rule mutated a resource or aspect not listed in its static `emits` array. | — | Declare every emitted `{ resource, aspects }` target in `DeriveAtomicRuleSpec.emits`. |
| `EXACT_LEDGER_OVERFLOW` | Distinct touched keys in one transaction exceeded `limits.maxExactFactsPerTx` (`10,000`) for a resource watched by an `AtomicRule` without `allowBulkSummary: true`. | — | Split large batch writes into chunked actions, raise `maxExactFactsPerTx`, or opt watching rules into `allowBulkSummary: true`. |
| `EFFECT_EXECUTION_FAILED` | An `immediate` `EffectRule` configured with `onFailure: "throw"` failed after exhausting retries when `meta.operationKey` was provided. | `committed: true` | **The SQLite transaction is already committed (`committed === true`).** Retry with the **exact same `operationKey`** so OneWrite repairs the failed effect without re-executing SQL mutations. |

> **Rollback compensation isolation**: If a transaction rolls back and one or more `ctx.onRollback` callbacks also throw, OneWrite preserves and rethrows the original error above, reports compensation errors to `observer.onRollbackError`, and attaches them as non-enumerable `err.suppressedRollbackErrors`.

---

## 2. `SqliteAuditorErrorCode` (`@onewrite/testing` — 6 Codes)

`SqliteAuditorError` extends `OneWriteError` (with `code = "INVALID_CONFIG"`) and adds `err.auditorCode` and `err.tableName`:

| `auditorCode` | Meaning | Resolution |
| :--- | :--- | :--- |
| `UNMAPPED_TABLE_WRITE` | A SQL statement modified a table neither mapped in `tables` nor exempted in `ignoreTables`. | Map the table to a `ResourceDescriptor` in `attachSqliteAuditor` or list internal tables (such as `audit_logs`) in `ignoreTables`. |
| `AUDITOR_UNTRACKED_WRITE` | A mapped table row was physically inserted, updated, or deleted in SQLite, but `FactJournal` has no matching entry. | Ensure the SQL statement runs inside `trackMutator` and `record` returns the corresponding primary key. |
| `AUDITOR_PHANTOM_FACT` | `FactJournal` recorded a mutation for a primary key that had no physical row change in SQLite (e.g., `UPDATE` matched `0` rows). | Check `Number(res.changes) > 0` before returning a fact from `trackMutator.record`. |
| `AUDITOR_OP_MISMATCH` | Physical net row operation (`create` / `update` / `delete`) differs from the net `op` folded in `ExactFactView`. | Align `op` in `trackMutator.record` (e.g., `INSERT OR REPLACE` on an existing row is physically `delete + create => update`). |
| `AUDITOR_PARENT_FK_MISMATCH` | Physical `OLD.<parentFkColumn>` or `NEW.<parentFkColumn>` captured by SQLite triggers disagrees with `initialKey` or `key` in `ExactFactView`. | Read the real previous parent column via `SELECT` inside the transaction before updating `folder_id`. |
| `AUDITOR_DDL_AFTER_ATTACH` | A new table was created via `CREATE TABLE` after `attachSqliteAuditor` attached triggers, without calling `auditor.refreshTriggers()`. | Run schema migrations before `attachSqliteAuditor`, or call `auditor.refreshTriggers()` right after dynamic DDL. |

---

## 3. Frontend Retry Classification (`@onewrite/reconciler`)

`defaultIsRetryableError(error)` treats an error from `onSave` as **non-retryable** (`0` automatic retries, immediate transition to `error` or `conflict`) when:
- `error.code` is one of: `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, `REVISION_CONFLICT`, `READONLY_MODE`, `MAINTENANCE_MODE`, `DRAINING`, `INVALID_CONFIG`, `CASCADE_DEPTH_EXCEEDED`; or
- `error.status` or `error.statusCode` is an HTTP `4xx` status (`400..499`) **other than** `408` (Request Timeout) and `429` (Too Many Requests).

Transient network errors, `408`, `429`, and `5xx` statuses are retried with exponential backoff (`defaultRetryBaseMs = 500`, `defaultRetryMaxMs = 8_000`, up to `defaultMaxRetries = 3`).
