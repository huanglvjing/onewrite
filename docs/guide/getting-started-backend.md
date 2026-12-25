# Getting Started: Backend SQLite Write Shell

> As of `@onewrite/core@0.1.0`, `@onewrite/sqlite@0.1.0`, and `@onewrite/testing@0.1.0`.

`@onewrite/core` and `@onewrite/sqlite` turn scattered write handlers into a single controlled Unit-of-Work pipeline for single-process SQLite applications (Electron/Tauri main processes, local AI agent daemons, CLI tools, and single-instance Node.js or Bun servers).

---

## 1. Requirements & Installation

- **Node.js `>= 22.13.0`** (provides built-in `node:sqlite` without CLI flags and native `require(esm)`) or **Bun `>= 1.2`**.
- Any validation library implementing `StandardSchemaV1` (Zod `v3.24+` / `v4`, Valibot `v1+`, ArkType `v2.1.28+`).

```bash
# pnpm
pnpm add @onewrite/core @onewrite/sqlite zod
pnpm add -D @onewrite/testing

# npm
npm install @onewrite/core @onewrite/sqlite zod
npm install -D @onewrite/testing

# bun
bun add @onewrite/core @onewrite/sqlite zod
bun add -d @onewrite/testing
```

---

## 2. Build Your First Controlled Write Pipeline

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

const db = new DatabaseSync(":memory:");
db.exec(`
  CREATE TABLE tasks (tenant_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id));
  CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, actor_id TEXT, task_id TEXT NOT NULL, op TEXT NOT NULL);
`);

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
        const keys = batch.affectedKeysOf(TaskRes);
        // Purge external or in-memory caches after COMMIT succeeds
        void keys;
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
```

---

## 3. Swapping SQLite Drivers

`@onewrite/sqlite` depends only on the structural `SyncSqlDatabase` interface (`exec` and `prepare().run/get/all`), so you can switch drivers with a single import change:

```ts
// Option A: Built-in Node.js SQLite (Node >= 22.13)
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync("./app.db");

// Option B: better-sqlite3
import Database from "better-sqlite3";
const db = new Database("./app.db");

// Option C: Bun native SQLite
import { Database } from "bun:sqlite";
const db = new Database("./app.db");
```

---

## 4. Physical Ledger Verification in Tests

Attach `attachSqliteAuditor` from `@onewrite/testing` during integration tests. It injects SQLite `TEMP TRIGGER` listeners onto your tables and verifies inside `observer.onBeforeCommit` that every physical `INSERT`, `UPDATE`, and `DELETE` matches `trackMutator.record` before `COMMIT` succeeds:

```ts
import { attachSqliteAuditor } from "@onewrite/testing";

const auditor = attachSqliteAuditor(db, {
  tables: {
    tasks: {
      resource: TaskRes,
      toRowPk: (k) => JSON.stringify([k.tenantId, k.taskId]),
    },
  },
  ignoreTables: ["audit_logs"],
});

// Pass auditor.observer into createOneWrite({ ..., observer: auditor.observer })
```

If any mutator modifies a row without recording it—or writes to an unmapped table—`SqliteAuditorError` is thrown before `COMMIT` and rolls back the transaction.
