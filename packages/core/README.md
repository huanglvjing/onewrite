<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/logo-light.svg" alt="OneWrite logo" width="240" />
</p>

# `@onewrite/core`

Zero-dependency controlled write execution shell with dual-layer fact journal and three-stage rules.

[![npm version](https://img.shields.io/npm/v/@onewrite/core?color=0284c7)](https://www.npmjs.com/package/@onewrite/core)
[![bundle size](https://img.shields.io/badge/min%2Bgzip-10.86%20kB-0284c7)](https://github.com/huanglvjing/onewrite/blob/main/package.json)
[![license](https://img.shields.io/badge/license-MIT-blue)](https://github.com/huanglvjing/onewrite/blob/main/LICENSE)

Part of **[OneWrite](https://github.com/huanglvjing/onewrite)** (write-side execution shell). Pair `@onewrite/core` with [`@onewrite/sqlite`](https://www.npmjs.com/package/@onewrite/sqlite) for synchronous SQLite transactions and [`@onewrite/testing`](https://www.npmjs.com/package/@onewrite/testing) for physical trigger auditing.

> **Experimental (`v0.x`):** Public APIs may evolve before `1.0`. `@onewrite/core` v0.1.0 targets single-process runtimes with synchronous SQLite drivers.

---

## How It Works

<p align="center">
  <img src="https://raw.githubusercontent.com/huanglvjing/onewrite/main/assets/write-lifecycle-light.svg" alt="OneWrite 12-step write action lifecycle from pre-lock gates through synchronous SQLite transaction to post-commit immediate and coalesced effects" width="760" />
</p>

Every `await ow.actions[name](input, meta)` call passes through pre-lock validation, fail-closed `AccessPolicy` and `GuardRule` checks, tenant-scoped idempotency lookup, and optional unlocked `prepare()`, then enters a synchronous transaction (`Action.run` + 4×4 fact folding + four-phase `derive -> version -> audit -> outbox` `AtomicRule` hooks), and finally dispatches post-commit `immediate` and `coalesced` `EffectRule` hooks plus scoped change streams.

---

## Installation

```bash
# pnpm
pnpm add @onewrite/core @onewrite/sqlite

# npm
npm install @onewrite/core @onewrite/sqlite

# yarn
yarn add @onewrite/core @onewrite/sqlite

# bun
bun add @onewrite/core @onewrite/sqlite
```

`@onewrite/core` has zero external runtime dependencies and uses Pure Web Standard APIs (no `node:*` imports). Input schemas accept any [`StandardSchemaV1`](https://standardschema.dev/) library (Zod `v3.24+` / `v4`, Valibot `v1+`, ArkType `v2.1.28+`).

---

## Minimal Example

```ts
import { DatabaseSync } from "node:sqlite";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineResource,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
} from "@onewrite/core";
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
} from "@onewrite/sqlite";
import { z } from "zod";

interface AppActor extends BaseActor {
  readonly id: string | null;
  readonly role: "member" | "admin";
  readonly scopeId: string;
}

const TaskRes = defineResource("task", {
  serializeKey: (k: { tenantId: string; taskId: string }) => `${k.tenantId}:${k.taskId}`,
});

function createMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: AppActor) {
  return {
    tasks: {
      create: trackMutator(journal, {
        run: (input: { taskId: string; title: string }) => {
          tx.prepare(
            "INSERT INTO tasks (tenant_id, id, title, version) VALUES (?, ?, ?, 1)"
          ).run(actor.scopeId, input.taskId, input.title);
          return { taskId: input.taskId, version: 1 };
        },
        record: ([input], res) => ({
          kind: "touch",
          resource: TaskRes,
          key: { tenantId: actor.scopeId, taskId: input.taskId },
          op: "create",
          entityVersion: res.version,
          detail: { title: input.title },
        }),
      }),
    },
  };
}

type AppEnv = OneWriteEnv<ReturnType<typeof createMutators>, SyncSqlDatabase, AppActor>;

const auditTaskRule = defineAtomicRule<AppEnv>()({
  id: "atomic:audit-task",
  phase: "audit",
  watch: [TaskRes],
  run: (tx, facts, meta) => {
    for (const entry of facts.entriesOf(TaskRes)) {
      tx.prepare(
        "INSERT INTO audit_logs (tenant_id, actor_id, task_id, op) VALUES (?, ?, ?, ?)"
      ).run(meta.actor.scopeId, meta.actor.id, entry.key.taskId, entry.op);
    }
  },
});

const createTask = defineAction<AppEnv>()({
  access: { roles: ["member", "admin"] },
  input: z.object({ taskId: z.string().min(1), title: z.string().min(1) }),
  run: (ctx, input) => ctx.mutators.tasks.create(input),
});

export async function runBackendQuickstart() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE tasks (tenant_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id));
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, actor_id TEXT, task_id TEXT NOT NULL, op TEXT NOT NULL);
  `);

  const invalidatedKeys: string[] = [];

  const ow = createOneWrite({
    driver: createSqliteDriver(db, createMutators),
    idempotencyStore: createSqliteIdempotencyStore(db),
    atomicRules: [auditTaskRule],
    effectRules: [
      defineEffectRule<AppEnv>()({
        id: "effect:purge-task-cache",
        watch: [TaskRes],
        delivery: { mode: "immediate", onFailure: "throw" },
        run: async (batch) => {
          for (const k of batch.affectedKeysOf(TaskRes)) {
            invalidatedKeys.push(`cache:${k.tenantId}:task:${k.taskId}`);
          }
        },
      }),
    ],
    actions: { "task.create": createTask },
  });

  const receipt = await ow.actions["task.create"](
    { taskId: "t_1", title: "Ship v0.1 docs" },
    {
      actor: { id: "u_alice", role: "member", scopeId: "org_1" },
      operationKey: "op_create_t_1",
    }
  );

  return { db, ow, receipt, invalidatedKeys };
}
```

---

## API Overview

| Export | Kind | Description |
| :--- | :--- | :--- |
| `createOneWrite` | Function | Assemble an `OneWriteInstance` (`epoch`, `seq`, `actions`, `readEnvelope`, `subscribe`, `getChangesSince`, `setSystemState`, `drain`). |
| `defineResource` | Function | Declare a `ResourceDescriptor` with `serializeKey`, optional `readVersion`, `belongsTo`, `cascadesTo`, and `coalesceThreshold`. |
| `trackMutator` | Function | Bind a synchronous storage write (`run`) and structured fact emitter (`record`) to `FactJournal`. |
| `defineAction` | Function | Curried factory (`defineAction<AppEnv>()(spec)`) defining `access`, `input`, optional `prepare`, and synchronous `run`. |
| `defineGuardRule` | Function | Curried factory (`defineGuardRule<AppEnv>()(spec)`) defining a pre-transaction authorization/policy guard. |
| `defineAtomicRule` | Function | Curried factory (`defineAtomicRule<AppEnv>()(spec)`) defining an in-transaction `derive`, `version`, `audit`, or `outbox` rule. |
| `defineEffectRule` | Function | Curried factory (`defineEffectRule<AppEnv>()(spec)`) defining a post-commit `immediate` or `coalesced` side-effect rule. |
| `OneWriteError` | Class | Branded error class (`OneWriteError.is`, `OneWriteError.Code`, `validationError`, `forbidden`, `notFound`, `revisionConflict`). |

Key exported TypeScript types include `OneWriteEnv`, `OneWriteConfig`, `OneWriteInstance`, `OneWriteObserver`, `ActionContext`, `ActionSpec`, `ActionBlueprint`, `AccessPolicy`, `MutationReceipt`, `ExactFactView`, `CommittedChangeBatch`, `ChangeStreamPacket`, `ReadEnvelope`, `StreamSubscribeOptions`, `SyncUnitOfWorkDriver`, `SyncIdempotencyStore`, `CoreLimitsConfig`, `ErrorCode`, and `StandardSchemaV1`.

---

## Configuration Limits & Defaults (`config.limits`)

| Option | Default | Description |
| :--- | :--- | :--- |
| `maxExactFactsPerTx` | `10_000` | Maximum distinct keys recorded per transaction for resources requiring exact `AtomicRule` views. |
| `defaultCoalesceThreshold` | `64` | Post-commit key count per parent scope above which `CommittedChangeBatch` folds keys into `wildcard`. |
| `maxCascadeDepth` | `4` | Maximum `derive` propagation rounds (`1..16`); exceeding with pending rules throws `CASCADE_DEPTH_EXCEEDED`. |
| `ringBufferCapacity` | `512` | In-memory change-stream catch-up buffer slots (power of two `>= 16`). |
| `defaultCoalesceWindowMs` | `16` | Cooldown batching window in milliseconds for `coalesced` rules and stream subscribers. |
| `slowAtomicPhaseWarnMs` | `50` | Threshold in milliseconds triggering `observer.onSlowAtomicPhase`. |
| `defaultDrainTimeoutMs` | `5_000` | Default timeout in milliseconds for `ow.drain()`. |
| `defaultPrepareTimeoutMs` | `30_000` | Default timeout in milliseconds for async `prepare()` hooks. |
| `defaultIdempotencyTtlMs` | `86_400_000` | Default TTL in milliseconds (`24h`) for persisted idempotency records. |
| `defaultEffectMaxRetries` | `2` | Default retry attempts for failed `EffectRule` runs. |
| `defaultEffectRetryBaseMs` | `50` | Base exponential backoff delay in milliseconds for `EffectRule` retries. |

---

## Compatibility & Limitations

- **Runtime**: Node.js `>= 22.13.0` (tested on Node 22+ and Bun `1.4+`), pure ESM (`require(esm)` supported on Node 22.13+).
- **Scope**: Single-process runtimes with synchronous transactions only. Multi-replica clusters, serverless functions, and async Postgres/Prisma drivers are not supported in `v0.x`.

## Links

- [Main Repository & Architecture Overview](https://github.com/huanglvjing/onewrite#readme)
- [Backend Getting Started Guide](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/getting-started-backend.md)
- [Core Concepts & 4×4 Ledger Algebra](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/concepts.md)
- [Error Codes Reference (18 Codes)](https://github.com/huanglvjing/onewrite/blob/main/docs/guide/errors.md)
