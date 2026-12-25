# Public API Inventory (`@onewrite/*` v0.1.0)

> Verified directly against `packages/*/src/index.ts`, `packages/*/src/config.ts`, and `packages/core/src/errors.ts`. Every public symbol documented across `README.md`, `README.zh-CN.md`, `packages/*/README.md`, `docs/guide/*`, `llms.txt`, and `llms-full.txt` must come from this inventory.

---

## 1. `@onewrite/core` (`packages/core/src/index.ts`)

### Runtime Exports (8)

| Symbol | Kind | Purpose |
| :--- | :--- | :--- |
| `createOneWrite` | Function | Assemble a controlled write instance with driver, actions, rules, optional idempotency store, observer, limits, and runtime environment. |
| `defineResource` | Function | Declare a data resource descriptor with `serializeKey`, optional `readVersion`, `belongsTo` parent edges, `cascadesTo` edges, and `coalesceThreshold`. |
| `trackMutator` | Function | Wrap a synchronous storage mutation function (`run`) with structured fact recording (`record`) bound to the active `FactJournal`. |
| `defineAction` | Function | Curried factory (`defineAction<AppEnv>()(spec)`) declaring a controlled write action with `access`, `input` (`StandardSchemaV1`), optional `prepare`, and synchronous `run`. |
| `defineGuardRule` | Function | Curried factory (`defineGuardRule<AppEnv>()(spec)`) declaring a pre-transaction guard check. |
| `defineAtomicRule` | Function | Curried factory (`defineAtomicRule<AppEnv>()(spec)`) declaring an in-transaction rule in phase `derive`, `version`, `audit`, or `outbox`. |
| `defineEffectRule` | Function | Curried factory (`defineEffectRule<AppEnv>()(spec)`) declaring a post-commit side-effect rule (`immediate` or `coalesced`). |
| `OneWriteError` | Class | Branded error class (`OneWriteError.is`, `OneWriteError.Code`, `validationError`, `forbidden`, `notFound`, `revisionConflict`). |

### Exported Types (52)

`AccessPolicy`, `ActionBlueprint`, `ActionCallMeta`, `ActionContext`, `ActionSpec`, `AtomicRuleSpec`, `BaseActor`, `BoundActionsMap`, `ChangeCatchupResult`, `ChangeStreamPacket`, `CommittedChangeBatch`, `CoreLimitsConfig`, `DefineActionFactory`, `DeriveAtomicRuleSpec`, `DeriveEmitTarget`, `EffectDelivery`, `EffectRuleSpec`, `EffectWarning`, `EntityOp`, `ErrorCode`, `ExactFactEntry`, `ExactFactView`, `ExecutionMode`, `ExecutionTrace`, `FactJournal`, `FactRecord`, `GuardRuleSpec`, `MutationReceipt`, `OneWriteConfig`, `OneWriteEnv`, `OneWriteErrorOptions`, `OneWriteInstance`, `OneWriteObserver`, `ParentEdge`, `PrepareContext`, `ReadEnvelope`, `ResolvedCoreLimitsConfig`, `ResourceChangeWire`, `ResourceConfig`, `ResourceDescriptor`, `RuleExecutionMeta`, `RuntimeEnvironment`, `SavepointRunner`, `StandardSchemaV1`, `StoredIdempotencyRecord`, `StreamSubscribeOptions`, `SyncIdempotencyStore`, `SyncUnitOfWorkDriver`, `SystemState`, `TerminalAtomicRuleSpec`, `VersionAtomicRuleSpec`.

### `OneWriteError.Code` (18 Error Codes)

`INVALID_CONFIG`, `CYCLE_DETECTED`, `CASCADE_DEPTH_EXCEEDED`, `INVALID_FACT_TRANSITION`, `NESTED_PREPARE_FORBIDDEN`, `READONLY_MODE`, `MAINTENANCE_MODE`, `DRAINING`, `VALIDATION_ERROR`, `FORBIDDEN`, `NOT_FOUND`, `PREPARE_TIMEOUT`, `REVISION_CONFLICT`, `IDEMPOTENCY_PAYLOAD_MISMATCH`, `SYNC_TX_ASYNC_FORBIDDEN`, `UNDECLARED_DERIVE_EMIT`, `EXACT_LEDGER_OVERFLOW`, `EFFECT_EXECUTION_FAILED`.

### `CoreLimitsConfig` Defaults (`packages/core/src/config.ts`)

| Option | Default | Constraint |
| :--- | :--- | :--- |
| `maxExactFactsPerTx` | `10_000` | Integer `>= 1` |
| `defaultCoalesceThreshold` | `64` | Integer `>= 1` |
| `maxCascadeDepth` | `4` | Integer `1..16` |
| `ringBufferCapacity` | `512` | Power of two `>= 16` |
| `defaultCoalesceWindowMs` | `16` | Integer `>= 1` |
| `slowAtomicPhaseWarnMs` | `50` | Number `> 0` |
| `defaultDrainTimeoutMs` | `5_000` | Number `> 0` |
| `defaultPrepareTimeoutMs` | `30_000` | Number `> 0` |
| `defaultIdempotencyTtlMs` | `86_400_000` | Number `> 0` (24 hours) |
| `defaultEffectMaxRetries` | `2` | Integer `>= 0` |
| `defaultEffectRetryBaseMs` | `50` | Integer `>= 1` |

---

## 2. `@onewrite/sqlite` (`packages/sqlite/src/index.ts`)

### Runtime Exports (2)

| Symbol | Kind | Purpose |
| :--- | :--- | :--- |
| `createSqliteDriver` | Function | Create a `SyncUnitOfWorkDriver` wrapping `node:sqlite`, `better-sqlite3`, or `bun:sqlite` with `BEGIN IMMEDIATE` and `SAVEPOINT`. |
| `createSqliteIdempotencyStore` | Function | Create a persistent SQLite-backed `SyncIdempotencyStore` with automatic table initialization and bounded expired-row cleanup. |

### Exported Types (8)

`ResolvedSqliteDriverConfig`, `ResolvedSqliteIdempotencyConfig`, `SqliteDriverConfig`, `SqliteIdempotencyConfig`, `SyncSqlDatabase`, `SyncSqlRunResult`, `SyncSqlStatement`.

### Defaults (`packages/sqlite/src/config.ts`)

| Config Interface | Option | Default |
| :--- | :--- | :--- |
| `SqliteDriverConfig` | `savepointPrefix` | `"ow_sp_"` |
| `SqliteDriverConfig` | `busyTimeoutMs` | `5_000` |
| `SqliteDriverConfig` | `enforceWalMode` | `true` |
| `SqliteIdempotencyConfig` | `tableName` | `"_onewrite_idempotency"` |
| `SqliteIdempotencyConfig` | `expiredCleanupBatchSize` | `32` |

---

## 3. `@onewrite/testing` (`packages/testing/src/index.ts`)

### Runtime Exports (5)

| Symbol | Kind | Purpose |
| :--- | :--- | :--- |
| `createFakeClock` | Function | Create a deterministic `FakeClock` implementing `RuntimeEnvironment` (`advanceBy`, `advanceByAsync`, `runAllTimers`). |
| `attachSqliteAuditor` | Function | Inject SQLite `TEMP TRIGGER` listeners and return `{ observer, auditedTables, refreshTriggers, reset, detach }` for pre-commit physical verification. |
| `SqliteAuditorError` | Class | Structured error subclass of `OneWriteError` carrying `auditorCode` and `tableName`. |
| `verifyActionCatalog` | Function | Verify that every registered action declares a non-empty `access` policy and optionally run unauthorized/rollback/idempotency probes. |
| `createOneWriteBoundaryRule` | Function | Create an ESLint rule preventing raw database imports or `.exec()` / `.prepare()` calls outside mutator modules. |

### Exported Types (14)

`ActionCatalogProbe`, `AuditableSqlStatement`, `AuditableSqliteDb`, `AuditedTableMapping`, `CatalogVerificationReport`, `EslintRuleContextLike`, `EslintRuleModuleLike`, `FakeClock`, `OneWriteBoundaryRuleOptions`, `SqliteAuditorErrorCode`, `SqliteAuditorHandle`, `SqliteAuditorOptions`, `VerifyActionCatalogOptions`.

---

## 4. `@onewrite/reconciler` (`packages/reconciler/src/index.ts`)

### Runtime Exports (17)

| Symbol | Kind | Purpose |
| :--- | :--- | :--- |
| `createReconcilerStore` | Function | Create a `ReconcilerStore` managing lazy `FieldStateMachine` instances and per-entity `EntityCoordinator` queues. |
| `ReconcilerStore` | Class | Flyweight field state store with `subscribeField`, `getFieldSnapshot`, `editField`, `flushField`, `getSummary`, `listPendingEntries`, `clearScope`. |
| `buildFieldCompositeKey` | Function | Format `(entityKey, fieldName)` into the store's composite lookup key (`${entityKey}\u0000${fieldName}`). |
| `FieldStateMachine` | Class | Single-field draft state machine implementing E1–E12 transitions, IME freeze, sibling-column fast-forward, and `deferredCanonical`. |
| `createWatermarkTracker` | Function | Create a `WatermarkTracker` for monotonic `{ epoch, seq }` read watermarks and change-stream gap detection. |
| `WatermarkTracker` | Class | Tracks `applyStreamPacket`, `reconcileRead`, `triggerFullResync`, `subscribeInvalidations`, `getCursor`, and `waitForSeq`. |
| `resolveReconcilerConfig` | Function | Validate and normalize `ReconcilerConfig` options with defaults. |
| `defaultIsRetryableError` | Function | Default retry predicate excluding non-retryable error codes and HTTP `400..499` (except `408` and `429`). |
| `defaultReconcilerEnv` | Constant | Default `ReconcilerEnvironment` backed by `globalThis` timers, `Date.now`, and `crypto.randomUUID`. |
| `DEFAULT_DEBOUNCE_MS` | Constant | `800` |
| `DEFAULT_MAX_CONFLICT_REBASES` | Constant | `3` |
| `DEFAULT_MAX_RETRIES` | Constant | `3` |
| `DEFAULT_RETRY_BASE_MS` | Constant | `500` |
| `DEFAULT_RETRY_MAX_MS` | Constant | `8_000` |
| `DEFAULT_WAIT_FOR_SEQ_TIMEOUT_MS` | Constant | `5_000` |
| `DEFAULT_CONFLICT_STRATEGY` | Constant | `"keep-local-and-flag"` |
| `DEFAULT_FIELD_NAME` | Constant | `"value"` |

### Exported Types (25)

`CachedWatermarkEntry`, `ChangeStreamPacket`, `ConflictStrategy`, `FieldConflict`, `FieldErrorInfo`, `FieldMachineState`, `FieldRegistrationOptions`, `InflightSave`, `PendingFieldEntry`, `PendingRemoteSnapshot`, `ReadEnvelope`, `ReconcileReadOutcome`, `ReconcilerCodedError`, `ReconcilerConfig`, `ReconcilerEnvironment`, `ReconcilerStoreOptions`, `ReconcilerSummary`, `ResolvedReconcilerConfig`, `ResourceChangeWire`, `SaveFieldFn`, `SaveFieldParams`, `SaveFieldResult`, `StreamInvalidationEvent`, `WatermarkTrackerOptions`.

---

## 5. `@onewrite/react` (`packages/react/src/index.ts`)

### Runtime Exports (7)

| Symbol | Kind | Purpose |
| :--- | :--- | :--- |
| `OneWriteProvider` | Component | Provide `ReconcilerStore` and `WatermarkTracker` instances via React Context (creates lazy defaults when omitted). |
| `useOneWriteContext` | Hook | Read `{ store, watermark }` from the nearest `OneWriteProvider`. |
| `useSyncedField` | Hook | Bind an autosaving field or grid cell to `ReconcilerStore` with cross-browser IME `inputProps` and conflict controls. |
| `useReconcilerSummary` | Hook | Subscribe to memoized `{ dirtyCount, inflightCount, errorCount, conflictCount }` counts for an optional entity prefix. |
| `useUnsavedGuard` | Hook | Track `hasUnsavedChanges`, `getPendingEntries`, `clearScope`, and optional `window` `beforeunload` protection. |
| `useStreamInvalidation` | Hook | Subscribe React effects to `WatermarkTracker` resource invalidation and epoch-reset events. |
| `createWatermarkedQueryFn` | Function | Wrap an async `ReadEnvelope` fetcher (such as a TanStack Query `queryFn`) with monotonic watermark protection. |

### Exported Types (9)

`NativeTextControlProps`, `OneWriteProviderProps`, `OneWriteReactContextValue`, `StreamInvalidationCallbacks`, `UseSyncedFieldOptions`, `UseSyncedFieldResult`, `UseUnsavedGuardOptions`, `UseUnsavedGuardResult`, `WatermarkedQueryOptions`.
