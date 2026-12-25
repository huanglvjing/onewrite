<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.svg" />
    <img alt="OneWrite logo" src="./assets/logo-light.svg" width="280" />
  </picture>
</p>

<h1 align="center">OneWrite</h1>

<p align="center">
  A zero-dependency write shell for SQLite apps and a conflict-aware autosave reconciler for React.
</p>

<p align="center">
  <a href="https://github.com/huanglvjing/onewrite/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/huanglvjing/onewrite/ci.yml?branch=main&label=CI" /></a>
  <a href="https://www.npmjs.com/package/@onewrite/core"><img alt="npm version" src="https://img.shields.io/npm/v/@onewrite/core?color=0284c7&label=%40onewrite%2Fcore" /></a>
  <a href="./package.json"><img alt="gzipped bundle size" src="https://img.shields.io/badge/min%2Bgzip-10.86%20kB%20%7C%205.03%20kB-059669" /></a>
  <a href="./LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue" /></a>
  <a href="./tsconfig.base.json"><img alt="TypeScript 6.0" src="https://img.shields.io/badge/TypeScript-6.0%20strict-3178c6" /></a>
  <a href="./packages/core/package.json"><img alt="Zero runtime dependencies" src="https://img.shields.io/badge/dependencies-0-0284c7" /></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> · <a href="./docs/guide/getting-started-frontend.md">Frontend Guide</a> · <a href="./docs/guide/getting-started-backend.md">Backend Guide</a> · <a href="./llms.txt">llms.txt</a>
</p>

> [!WARNING]
> **Status:** `experimental (v0.x) — API may change before 1.0`. Review [Is OneWrite right for you?](#is-onewrite-right-for-you) and [Known limitations](#known-limitations) before adopting in production.

---

## What is OneWrite?

OneWrite is a set of zero-dependency TypeScript packages that standardize **how local SQLite writes execute** and **how frontend autosave inputs reconcile concurrent updates**.

The project is split into two independent halves that share zero runtime coupling—you can adopt either side alone or pair them over plain JSON envelopes:

- **Write side (`@onewrite/core` + `@onewrite/sqlite` + `@onewrite/testing`)**: Routes every application write through one controlled Unit-of-Work pipeline—schema validation (`StandardSchemaV1`), fail-closed authorization, tenant-scoped idempotency, synchronous SQLite `BEGIN IMMEDIATE` / `SAVEPOINT` transactions, four-phase in-transaction rules (`derive -> version -> audit -> outbox`), and post-commit cache invalidation plus coalesced change streams.
- **Read side (`@onewrite/reconciler` + `@onewrite/react`)**: Protects autosaving form fields and data-grid cells against background refresh draft overwrites, Chinese/Japanese/Korean (CJK) IME composition interruptions, multi-column row-version self-conflicts, and out-of-order query responses—working with **any** REST, GraphQL, tRPC, or IPC backend.

| Package | Role | Target Runtime | Third-Party Runtime Deps |
| :--- | :--- | :--- | :---: |
| [`@onewrite/core`](./packages/core/README.md) | Controlled synchronous Unit-of-Work shell, 4×4 fact journal, three-stage rules | Single-process Node.js `>= 22.13` / Bun / Electron main | `0` |
| [`@onewrite/sqlite`](./packages/sqlite/README.md) | Duck-typed synchronous SQLite driver & persistent idempotency store | `node:sqlite`, `better-sqlite3`, `bun:sqlite` | `0` |
| [`@onewrite/testing`](./packages/testing/README.md) | SQLite `TEMP TRIGGER` physical auditor, `FakeClock`, catalog verifier, ESLint rule | Dev & test suites only (`devDependencies`) | `0` |
| [`@onewrite/reconciler`](./packages/reconciler/README.md) | Flyweight field state machine, per-row `EntityCoordinator`, read watermarks | Any browser, WebView, Node.js, or Bun runtime | `0` |
| [`@onewrite/react`](./packages/react/README.md) | React 18/19 hooks (`useSyncedField`, `useReconcilerSummary`, `useUnsavedGuard`) | React `>= 18.0.0` (optional TanStack Query `>= 5.0`) | `0` |

---

## Demo

<p align="center">
  <img src="./assets/demo.gif" alt="Side-by-side animation comparing a plain controlled React input losing an active Chinese Pinyin draft during a 500ms background refresh against @onewrite/react useSyncedField preserving the draft, fast-forwarding row version v1 to v3, and autosaving v4" width="780" />
</p>

**What happens in the demo above:** A user types a Chinese note using Pinyin IME on row `task:t_1` (`version = 1`) while a background AI worker updates a neighbor column (`priority: "normal" -> "urgent"`, advancing row `version` to `2` and `3`).
- **Left (plain controlled React `<input>`):** As soon as the `v2` snapshot arrives, `setState` resets the input value back to `"原始备注"`, wiping the uncommitted Pinyin composition mid-word.
- **Right (`@onewrite/react` `useSyncedField`):** The priority badge updates immediately to `urgent`, while `isComposing` shields the active input. Because `note` itself did not change on the server, the reconciler silently fast-forwards `baseVersion` (`1 -> 2 -> 3`); 800 ms after composition finishes, the note saves cleanly at `v4` with zero false conflict dialogs.

Run the interactive 5,000-cell Vite demo locally:

```bash
pnpm install && pnpm run build
pnpm --filter @onewrite-examples/virtual-grid-board dev
```

---

## Why OneWrite?

In rich desktop and full-stack apps, the same SQLite tables are mutated from **UI handlers, background jobs, CLI scripts, and AI agent tools** ($N$ entry points), while each write carries $M$ cross-cutting obligations (tenant auth, optimistic lock version checks, derived parent counts, audit logs, cache invalidation, UI broadcast). Relying on humans—or stateless AI coding sessions—to hand-assemble all $M$ steps inside every handler leads to silent omissions.

**Without OneWrite (manual ritual repeated in every handler):**

```ts
export async function moveDocHandler(db: SyncSqlDatabase, redis: Redis, ws: WsHub, req: MoveReq) {
  // Easy to forget one of these steps in the next endpoint or AI-generated tool:
  if (!canEdit(req.actor)) throw new Error("FORBIDDEN");
  db.exec("BEGIN IMMEDIATE");
  try {
    const old = db.prepare("SELECT folder_id, version FROM docs WHERE id = ?").get(req.docId);
    db.prepare("UPDATE docs SET folder_id = ?, version = version + 1 WHERE id = ?").run(req.toFolderId, req.docId);
    db.prepare("UPDATE folders SET doc_count = doc_count - 1 WHERE id = ?").run(old.folder_id);
    db.prepare("UPDATE folders SET doc_count = doc_count + 1 WHERE id = ?").run(req.toFolderId);
    db.prepare("INSERT INTO audit_logs (actor_id, doc_id, op) VALUES (?, ?, 'move')").run(req.actor.id, req.docId);
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  await redis.del([`folder:${oldFolderId}`, `folder:${req.toFolderId}`]); // Forgotten? Stale cache!
  ws.broadcast({ resource: "doc", id: req.docId });                       // Forgotten? Frozen UI!
}
```

**With OneWrite (register rules once on `DocRes` / `FolderRes`; each Action expresses only domain intent):**

```ts
// Rules (derive folder counts, write audit_logs in-tx, purge Redis & broadcast post-commit)
// are declared once on DocRes and FolderRes at startup.
export const moveDoc = defineAction<AppEnv>()({
  access: { roles: ["member", "admin"] },
  requireOperationKey: true,
  input: z.object({ docId: z.string(), toFolderId: z.string(), expectedVer: z.number().int() }),
  run: (ctx, input) => ctx.mutators.docs.move(input),
});

// Every caller (IPC, HTTP route, AI tool) invokes the same controlled entry point:
const receipt = await ow.actions["doc.move"](input, { actor, operationKey });
```

---

## Is OneWrite right for you?

### ✅ Good fit

- **Electron or Tauri desktop apps** backed by local SQLite (`better-sqlite3` or `node:sqlite`) where UI panels and built-in AI tools mutate shared tables concurrently.
- **Local AI agents, MCP servers, and CLI daemons** running on Node.js `>= 22.13` or Bun (`bun:sqlite`) that need transactional audit trails, idempotency, and deterministic side effects.
- **Single-instance Node.js or Bun web services** running embedded SQLite in WAL mode.
- **Data-heavy React 18/19 frontends** with autosaving forms, CJK IME users, or virtualized editable grids—**regardless of what backend stack you use**.

### ⚠️ Not in v1 (deferred, not committed)

- **Asynchronous client/server databases** (`pg`, Postgres, PGlite, MySQL, Kysely async, Prisma `v7.5+`, remote HTTP `@libsql/client`).
- **Multi-replica server clusters** (Kubernetes multiple pods, PM2 cluster mode) where in-memory `seq`, `RingBuffer`, and `Singleflight` are not shared across processes.
- **Stateless serverless functions** (AWS Lambda, Vercel Functions) where container freeze after HTTP response return can drop `16ms` coalesced timers.
- **Cloudflare Durable Objects (`SqlStorage`)** and **AI/MCP JSON Schema tool projection** (deferred until dedicated runtime adapters are tested).

### ❌ Non-goals (permanent boundaries)

1. **Not an ORM or SQL parser**: Write raw SQL or synchronous Drizzle queries inside `trackMutator`; OneWrite never parses SQL strings at runtime.
2. **No simulated ACID over non-transactional stores**: Cloudflare D1 (`db.batch` static arrays) and interactive-transaction-less KV stores are explicitly unsupported.
3. **Not a durable multi-day workflow engine**: Use Temporal or DBOS for long-running distributed sagas.
4. **Not a rich-text CRDT or offline replica engine**: Use Yjs/Loro for character-level collaborative docs, or Zero/PowerSync for multi-day offline database sync.
5. **No implicit runtime magic**: No `AsyncLocalStorage` transaction ambient context, no deep ORM `Proxy` interception, and no experimental decorators.

### Deployment Model Matrix

| Deployment Topology | Write Side (`@onewrite/core` + `sqlite`) | Read Side (`@onewrite/reconciler` + `react`) | Notes |
| :--- | :---: | :---: | :--- |
| Electron / Tauri desktop app | ✅ Supported | ✅ Supported | Primary full-stack target (IPC bridge). |
| Single-instance Node.js (`>= 22.13`) / Bun server | ✅ Supported | ✅ Supported | Embedded SQLite with `PRAGMA journal_mode = WAL`. |
| Local CLI / AI agent daemon | ✅ Supported | N/A | Deterministic idempotency and audit rules. |
| Multi-pod K8s / Postgres / Prisma REST or GraphQL API | ❌ Not in v1 | ✅ Supported | Use `@onewrite/react` + `@onewrite/reconciler` standalone against your existing HTTP/GraphQL endpoints. |
| Serverless (Lambda / Vercel / Cloudflare Workers + D1) | ❌ Unsupported | ✅ Supported | Frontend reconciler works; write shell requires long-lived single-process state. |

---

## Quick start

<details open>
<summary><strong>Path A: Frontend only (React 18/19 — works with any REST, GraphQL, or IPC backend)</strong></summary>

Install `@onewrite/reconciler` and `@onewrite/react`:

```bash
pnpm add @onewrite/reconciler @onewrite/react
# or: npm install @onewrite/reconciler @onewrite/react
# or: yarn add @onewrite/reconciler @onewrite/react
# or: bun add @onewrite/reconciler @onewrite/react
```

Bind two editable columns on the same row (`entityKey = "task:42"`) to any async save function:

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

**Three progressive backend protocol tiers (`onSave` contract):**
- **L1 (No row versions):** Pass `serverVersion={0}` and return `{ newVersion: 0 }`. Unlocks draft protection during polling, CJK IME freeze, `deferredCanonical` cursor stability, and flyweight pooling.
- **L2 (Row version + HTTP 409):** Return `{ newVersion: 6 }` or throw `{ status: 409 }`. Adds per-row `EntityCoordinator` FIFO version chaining across columns and silent version fast-forward when neighbor columns change.
- **L3 (Structured conflict payload):** On conflict, throw `{ code: "REVISION_CONFLICT", remoteVersion: 6, remoteValue: "server text" }`. Adds transparent in-flight sibling-column auto-rebase and 3-way conflict UI (`acceptRemote` / `forceOverwrite` / `resolveConflict`).

</details>

<details>
<summary><strong>Path B: Backend write shell with SQLite (Node.js &gt;= 22.13 or Bun)</strong></summary>

Install `@onewrite/core`, `@onewrite/sqlite`, and any `StandardSchemaV1` validator (such as `zod`):

```bash
pnpm add @onewrite/core @onewrite/sqlite zod
# or: npm install @onewrite/core @onewrite/sqlite zod
# or: yarn add @onewrite/core @onewrite/sqlite zod
# or: bun add @onewrite/core @onewrite/sqlite zod
```

Run a complete controlled write pipeline using built-in `node:sqlite` (requires Node.js `>= 22.13.0`):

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

**Swapping SQLite engines requires only changing how `db` is constructed:**
- `better-sqlite3`: `import Database from "better-sqlite3"; const db = new Database("./app.db");`
- `bun:sqlite`: `import { Database } from "bun:sqlite"; const db = new Database("./app.db");`

</details>

**Full-stack & interactive examples in this repository:**
- [`examples/virtual-grid-board`](./examples/virtual-grid-board): Runnable Vite React app demonstrating 5,000 mounted clean cells (`activeMachineCount === 0`), multi-column row editing, background AI neighbor updates, and conflict resolution.
- [`examples/desktop-doc-workspace`](./examples/desktop-doc-workspace): Multi-tenant document workspace with cross-folder moves, derived folder counts, transactional audit logs, Redis cache invalidation, and `TEMP TRIGGER` physical auditing.

---

## How it works

### 1. System Architecture

```mermaid
flowchart LR
  subgraph WriteSide["Write Side (Single-Process SQLite)"]
    Callers["UI IPC / HTTP Route / AI Agent"]
    Core["@onewrite/core\nGates -> Sync Tx -> 4-Phase AtomicRules\n-> Post-Commit EffectRules"]
    Sqlite["@onewrite/sqlite\nnode:sqlite / better-sqlite3 / bun:sqlite\n+ Idempotency Store"]
    Testing["@onewrite/testing\nTEMP TRIGGER Auditor + FakeClock\n+ Catalog Verifier + ESLint Rule"]
    Callers -->|"await ow.actions[name](input, meta)"| Core
    Core <-->|"BEGIN IMMEDIATE / SAVEPOINT"| Sqlite
    Testing -.->|"onBeforeCommit verification"| Sqlite
  end

  subgraph Bridge["Optional Wire Protocol (Zero Direct Coupling)"]
    Wire["ChangeStreamPacket { epoch, scopeId, fromSeq, toSeq }\nReadEnvelope { epoch, seq, data }\nentityVersion + REVISION_CONFLICT"]
  end

  subgraph ReadSide["Read Side (Works with Any Backend)"]
    Reconciler["@onewrite/reconciler\nReconcilerStore + EntityCoordinator\n+ FieldStateMachine + WatermarkTracker"]
    ReactPkg["@onewrite/react\nOneWriteProvider + useSyncedField\n+ useReconcilerSummary + useUnsavedGuard"]
    ReactPkg <-->|"useSyncExternalStore"| Reconciler
  end

  Core -.->|"subscribe / readEnvelope"| Wire
  Wire -.->|"applyStreamPacket / reconcileRead"| Reconciler
  ReactPkg -.->|"onSave({ value, expectedVersion })"| Callers
```

<details>
<summary>View rendered SVG architecture diagram</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg" />
    <img alt="OneWrite write-side and read-side architecture diagram" src="./assets/architecture-light.svg" width="820" />
  </picture>
</p>

</details>

The write shell and the frontend reconciler are decoupled at the package level. When used together, `@onewrite/core` emits scoped `ChangeStreamPacket` notifications (`{ epoch, scopeId, fromSeq, toSeq, changes }`) and wraps synchronous reads in `ow.readEnvelope(readFn)` (`{ epoch, seq, data }`), which `@onewrite/reconciler` consumes via `WatermarkTracker`.

### 2. Write Action Lifecycle

```mermaid
sequenceDiagram
  autonumber
  participant Caller as Caller (UI / Route / Agent)
  participant Gate as Pre-Tx Gates & Prepare
  participant Tx as Sync SQLite Tx (BEGIN IMMEDIATE)
  participant Post as Post-Commit Dispatcher

  Caller->>Gate: await ow.actions[name](rawInput, meta)
  Gate->>Gate: 1. SystemState check (draining / maintenance / readonly)
  Gate->>Gate: 2. requireOperationKey check & payloadHash(rawInput)
  Gate->>Gate: 3. StandardSchemaV1 input validation
  Gate->>Gate: 4. Fail-closed AccessPolicy & GuardRules
  Gate->>Gate: 5. Tenant-scoped idempotency lookup & Singleflight
  opt Action defines async prepare()
    Gate->>Gate: 6. Unlocked prepare(prepCtx, input) + prepCtx.pin()
  end
  Gate->>Tx: 7. Enter synchronous transaction (no await allowed)
  Tx->>Tx: Re-check findInTx & verify pinned versions
  Tx->>Tx: Action.run(ctx) -> trackMutator -> 4x4 FactJournal
  Tx->>Tx: AtomicRules: derive -> version -> audit -> outbox
  Tx->>Tx: idempotencyStore.saveInTx & observer.onBeforeCommit
  Tx-->>Post: COMMIT
  Post->>Post: Advance seq & append scoped batch to 512-slot RingBuffer
  par Immediate Effects
    Post->>Post: Await immediate EffectRules & markEffectsDone
    Post-->>Caller: Return MutationReceipt { data, epoch, seq, entityVersions }
  and Coalesced Effects & Subscribers
    Post--)Post: Leading 0ms + 16ms per-scope coalesced stream delivery
  end
```

<details>
<summary>View rendered SVG write lifecycle diagram</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/write-lifecycle-dark.svg" />
    <img alt="OneWrite write action lifecycle diagram" src="./assets/write-lifecycle-light.svg" width="820" />
  </picture>
</p>

</details>

Notice the strict separation of concerns: raw input hashing happens **before** schema defaults run so dynamic defaults cannot break retry hashes; `AccessPolicy` runs **after** `StandardSchemaV1` validation so custom predicates receive typed inputs; all asynchronous I/O stays outside `BEGIN IMMEDIATE ... COMMIT`; and `EffectRule` hooks fire only after `COMMIT` succeeds.

### 3. Field State Machine & Row Coordination

```mermaid
stateDiagram-v2
  [*] --> clean
  clean --> dirty: edit(val) [val != baseValue]
  clean --> composing: compositionStart()
  composing --> dirty: compositionEnd(finalVal) [finalVal != baseValue]
  composing --> clean: compositionEnd(finalVal) [finalVal == baseValue]
  dirty --> composing: compositionStart() (cancels debounce)
  dirty --> clean: edit(baseValue) or matching remote snapshot
  dirty --> conflict: remote snapshot modifies same column
  dirty --> saving: debounce / flush() via EntityCoordinator FIFO queue
  saving --> clean: onSave ok (or deferredCanonical while focused)
  saving --> saving: sibling-column REVISION_CONFLICT (auto-rebase <= 3)
  saving --> retrying: transient network / 5xx error (backoff <= maxRetries)
  retrying --> saving: retry timer fires
  retrying --> dirty: new edit() cancels retry timer
  saving --> conflict: same-column REVISION_CONFLICT with remoteValue
  saving --> error: deterministic 4xx / exhausted retries or rebases
  conflict --> clean: acceptRemote()
  conflict --> saving: forceOverwrite() / resolveConflict(val)
  error --> dirty: edit(nextVal)
```

<details>
<summary>View rendered SVG field state machine diagram</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/field-state-dark.svg" />
    <img alt="OneWrite field state machine diagram" src="./assets/field-state-light.svg" width="820" />
  </picture>
</p>

</details>

Clean cells allocate zero `FieldStateMachine` instances in `ReconcilerStore`. When multiple fields on the same row (`entityKey`) become dirty, `EntityCoordinator` queues their `onSave` calls in FIFO order and forwards each completed save's `newVersion` to the next queued column on that row, preventing self-inflicted version conflicts.

---

## Core concepts

| Concept | Package | One-Sentence Definition |
| :--- | :--- | :--- |
| `Action` (`defineAction`) | `@onewrite/core` | Controlled write entry point bundling mandatory `access`, `StandardSchemaV1` validation, optional unlocked `prepare`, and synchronous `run`. |
| `ActionContext` | `@onewrite/core` | Restricted capability object (`mutators`, `actor`, `invoke`, `checkpoint`, `onRollback`) passed to `Action.run` without exposing raw `tx`. |
| `Mutator` (`trackMutator`) | `@onewrite/core` | Synchronous storage mutation wrapper pairing a SQL `run` function with a structured `record` callback into `FactJournal`. |
| `FactJournal` / `ExactFactView` | `@onewrite/core` | In-transaction 4×4 net-folding ledger preserving exact primary keys and `detail` payloads for `AtomicRule` consumers. |
| `CommittedChangeBatch` | `@onewrite/core` | Post-commit batch with `detail` stripped and scopes over `64` keys folded into `wildcard` entries for bounded memory and wire size. |
| `Resource` (`defineResource`) | `@onewrite/core` | Descriptor defining an entity's immutable `serializeKey`, optional `readVersion`, `belongsTo` parent mappings, and `cascadesTo` edges. |
| `AtomicRule` | `@onewrite/core` | Synchronous in-transaction rule sorted deterministically across phases `derive`, `version`, `audit`, and `outbox`. |
| `EffectRule` | `@onewrite/core` | Post-commit side effect delivered either `immediate` (awaited before receipt) or `coalesced` (leading `0ms` + `16ms` window). |
| `GuardRule` & `AccessPolicy` | `@onewrite/core` | Fail-closed pre-transaction authorization checks (`"public"`, `"authenticated"`, `{ roles }`, or typed predicate). |
| `MutationReceipt` | `@onewrite/core` | Structured write result containing `data`, `epoch`, `seq`, `entityVersions`, `idempotentReplay`, `effectWarnings`, and `trace`. |
| `epoch` / `seq` | `@onewrite/core`, `@onewrite/reconciler` | Random instance UUID (`epoch`) paired with a monotonic commit sequence (`seq`) to detect process restarts and gaps. |
| `ReadEnvelope` | `@onewrite/core`, `@onewrite/reconciler` | Atomic read wrapper `{ epoch, seq, data }` produced by synchronous `ow.readEnvelope(readFn)`. |
| `ChangeStreamPacket` | `@onewrite/core`, `@onewrite/reconciler` | Tenant-scoped post-commit broadcast packet `{ epoch, scopeId, fromSeq, toSeq, changes }`. |
| `ReconcilerStore` | `@onewrite/reconciler` | External flyweight store separating field listeners from lazily allocated `FieldStateMachine` instances and memoized summaries. |
| `FieldStateMachine` | `@onewrite/reconciler` | Per-field state machine governing drafts, CJK IME composition freezes, retries, and 3-way conflicts. |
| `EntityCoordinator` | `@onewrite/reconciler` | Per-`entityKey` FIFO save queue that chains row versions across sibling fields on the same entity. |
| `deferredCanonical` | `@onewrite/reconciler` | State flag that postpones server-normalized text (such as `trim()`) until `blur()` so active cursors never jump. |
| `WatermarkTracker` | `@onewrite/reconciler` | Monotonic read guard that drops responses older than the currently rendered `cachedSeq` while accepting cold-cache loads. |

Deep dive: [`docs/guide/concepts.md`](./docs/guide/concepts.md).

---

## Guarantees & trade-offs

| Guarantee | Mechanism in Code | Trade-off / Requirement |
| :--- | :--- | :--- |
| **No lock-held async stalls** | `Action.run`, `trackMutator`, and `AtomicRule` reject Thenables at compile time and runtime (`SYNC_TX_ASYNC_FORBIDDEN`). | External HTTP/file I/O must live in pre-lock `prepare()` or post-commit `EffectRule`. |
| **Zero phantom notifications on rollback** | `seq`, `RingBuffer`, `EffectRule`, and `ow.subscribe` only execute after SQLite `COMMIT` returns; nested `checkpoint` / `invoke` use an `O(1)` Undo-Log stack that also rolls back `derive` triggers. | Mutations executed outside `trackMutator` are invisible unless caught by `@onewrite/testing` in tests. |
| **Idempotent post-commit effect repair** | `SyncIdempotencyStore` records `effects_done = 0` inside the SQLite transaction and flips it to `1` only after `immediate` effects finish. | `immediate` `EffectRule` handlers (e.g., `redis.del`) must themselves be idempotent across retries. |
| **Bounded broadcast & ring-buffer memory** | `CommittedChangeBatch` strips `detail` and folds scopes over `defaultCoalesceThreshold` (`64`) into `wildcard`; `ExactFactView` enforces `maxExactFactsPerTx` (`10,000`) per exact-audited resource. | Very large bulk migrations (> 10,000 rows in one tx) should chunk writes or set `allowBulkSummary: true` on watching rules. |
| **Isolated post-commit & rollback faults** | Throwing/rejecting `ow.subscribe` listeners and `ctx.onRollback` callbacks are caught in per-callback cabins (`onSubscriberError` / `onRollbackError`), preserving original business errors. | Change-stream delivery is single-process memory only (512-slot `RingBuffer`); clients lagging > 512 batches receive `resync_required`. |

---

## Compatibility

Status levels: **✅ Tested in CI / test suite** · **🟡 Expected compatible (structural / Standard Schema contract, not directly run in CI)** · **❌ Not supported**

| Component / Runtime | Status | Details |
| :--- | :---: | :--- |
| **Node.js `22.13+` & `24+`** | ✅ Tested | CI matrix runs `Node 22` and `Node 24`; locally verified on `Node 26` as well. Pure ESM with `require(esm)` verification (`#38`). |
| **Bun `1.4+` & `bun:sqlite`** | ✅ Tested | CI runs `verify-bun` job against native `bun:sqlite` (file WAL, `SAVEPOINT`, `BigInt`, TTL pruning). |
| **Built-in `node:sqlite` (`DatabaseSync`)** | ✅ Tested | Zero native addon compilation required on Node `>= 22.13` (note: Node still marks `node:sqlite` experimental upstream). |
| **`better-sqlite3`** | 🟡 Expected | Matches `SyncSqlDatabase` (`exec`, `prepare().run/get/all`) duck-typed contract. |
| **Drizzle ORM (sync SQLite mode)** | 🟡 Expected | Synchronous SQLite queries can run inside `trackMutator` over the shared SQLite handle. |
| **Zod `v4` (`^4.6.7`)** | ✅ Tested | Directly tested across `@onewrite/core` and workspace examples via `StandardSchemaV1`. |
| **Zod `v3.24+` / Valibot `v1+` / ArkType `v2.1.28+`** | 🟡 Expected | Compatible via the `StandardSchemaV1` (`~standard.validate`) specification. |
| **React `19` (`<StrictMode>`) + TanStack Query `v5`** | ✅ Tested | Tested in `packages/react/test/react-reconciler.test.tsx` and live Vite browser demo. |
| **React `18`** | 🟡 Expected | Declared in `peerDependencies` (`>= 18.0.0`); uses standard React 18 `useSyncExternalStore`. |
| **Postgres / MySQL / Prisma / Cloudflare D1** | ❌ Unsupported | Write shell requires synchronous in-process SQLite transactions in `v0.x` (frontend reconciler works with any backend over HTTP). |

---

## Comparison

| Tool / Pattern | Primary Strength | How OneWrite Differs | Combine Together? |
| :--- | :--- | :--- | :---: |
| **CDC / WAL Streaming** (Debezium, ElectricSQL) | Storage-level capture of all SQL writes, including external scripts. | OneWrite runs pre-lock auth/idempotency, synchronous in-transaction derivations, and awaited `immediate` cache purges before returning a receipt. | Yes (write `outbox` in OneWrite, stream via CDC). |
| **Native SQL Triggers** | Engine-enforced `OLD`/`NEW` row access inside SQLite. | OneWrite keeps complex cross-table rules in typed TypeScript and uses `TEMP TRIGGER` in `@onewrite/testing` to audit mutators during tests. | Yes. |
| **ORM Query Hooks** (Prisma `$extends`) | Lightweight per-query interception. | ORM hooks fire per statement rather than at Unit-of-Work commit, risking phantom notifications on later rollback and missing 4×4 net fact folding. | Yes (wrap ORM queries in `trackMutator`). |
| **TanStack Query Optimistic Updates** | Server-cache fetching, pagination, and query invalidation. | `@onewrite/reconciler` operates at the input/cell level: CJK IME protection, `deferredCanonical` cursor stability, per-row multi-column `EntityCoordinator`, and monotonic `createWatermarkedQueryFn`. | Yes (recommended pairing). |
| **Local-First Sync Engines** (Zero, LiveStore) | Full client-side replica queries and offline persistence. | `@onewrite/reconciler` (`5.03 kB`) needs zero sync server or event-sourced backend rewrite; drops onto existing REST/GraphQL/IPC endpoints. | Choose one per app architecture. |
| **CRDTs** (Yjs, Loro) | Real-time character-level collaborative rich text and offline merging. | OneWrite targets structured relational fields and data-grid cells with row-level optimistic locking, without CRDT document history overhead. | Yes (Yjs for doc body, OneWrite for metadata/grids). |

Full breakdown: [`docs/guide/comparison.md`](./docs/guide/comparison.md).

---

## Packages

Sizes measured via `pnpm size` (`size-limit`, minified + gzipped, all runtime dependencies included, as of `v0.1.0`):

| Package | Version | Min + Gzip Size | Summary | Docs |
| :--- | :---: | :---: | :--- | :---: |
| `@onewrite/core` | `0.1.0` | **10.86 kB** (limit `12 kB`) | Controlled Unit-of-Work shell, 4×4 fact journal, three-stage rules | [README](./packages/core/README.md) |
| `@onewrite/sqlite` | `0.1.0` | ~2.0 kB + `core` | Duck-typed synchronous SQLite driver & persistent idempotency store | [README](./packages/sqlite/README.md) |
| `@onewrite/testing` | `0.1.0` | Dev/test only | `TEMP TRIGGER` physical auditor, `FakeClock`, catalog verifier, ESLint rule | [README](./packages/testing/README.md) |
| `@onewrite/reconciler` | `0.1.0` | **5.03 kB** (limit `6 kB`) | Entity-coordinated field state machine, flyweight store, read watermarks | [README](./packages/reconciler/README.md) |
| `@onewrite/react` | `0.1.0` | ~2.1 kB + `reconciler` | React 18/19 hooks with cross-browser CJK IME `inputProps` & watermarks | [README](./packages/react/README.md) |

---

## Error codes

All write-side errors are instances of `OneWriteError` (detect with `OneWriteError.is(err)`). Full details and `@onewrite/testing` `SqliteAuditorErrorCode` values are documented in [`docs/guide/errors.md`](./docs/guide/errors.md).

<details>
<summary><strong>Expand all 18 <code>OneWriteError.Code</code> values</strong></summary>

| `OneWriteError.Code` | When Thrown | Typical Fix |
| :--- | :--- | :--- |
| `INVALID_CONFIG` | Invalid `limits`, unsafe SQL identifier, failed WAL check, or missing `access` policy in `verifyActionCatalog`. | Fix startup configuration or SQL table/savepoint identifiers. |
| `CYCLE_DETECTED` | Cycle in resource `belongsTo` / `cascadesTo` edges or `AtomicRule` dependency graph. | Break circular `derive` `emits -> watch` or `after` edges; use `watchAspects`. |
| `CASCADE_DEPTH_EXCEEDED` | Pending `derive` rules remain after `limits.maxCascadeDepth` rounds (default `4`). | Flatten derivation chain or increase `limits.maxCascadeDepth` (up to `16`). |
| `INVALID_FACT_TRANSITION` | Illegal same-tx fact sequence (`create -> create`, `update -> create`, `delete -> update/move/delete`, or `move` changing `serializeKey`). | Fix `trackMutator.record` to reflect real SQLite row transitions. |
| `NESTED_PREPARE_FORBIDDEN` | `ctx.invoke(subAction)` called with an action defining async `prepare()`. | Keep async `prepare()` on outer root actions only. |
| `READONLY_MODE` | Action called while `ow.setSystemState("readonly")` is active. | Block or defer UI mutations until `"normal"` state resumes. |
| `MAINTENANCE_MODE` | Action called while `ow.setSystemState("maintenance")` is active. | Retry after maintenance window finishes. |
| `DRAINING` | Action called after `ow.drain()` started shutdown. | Stop accepting incoming writes before calling `ow.drain()`. |
| `VALIDATION_ERROR` | `StandardSchemaV1` validation failed, missing required `operationKey`, or circular input object. | Validate client payload or attach `meta.operationKey`. |
| `FORBIDDEN` | Fail-closed `AccessPolicy` or `GuardRule` rejected `meta.actor`. | Authenticate user or check `actor.role` / `actor.scopeId`. |
| `NOT_FOUND` | Thrown via `OneWriteError.notFound(resource, key)`. | Handle missing row (HTTP 404 / refresh view). |
| `PREPARE_TIMEOUT` | Async `prepare()` exceeded `defaultPrepareTimeoutMs` (`30_000` ms) or `meta.signal` aborted. | Tune upstream timeout or `limits.defaultPrepareTimeoutMs`. |
| `REVISION_CONFLICT` | Optimistic lock mismatch on `prepCtx.pin` or `OneWriteError.revisionConflict`. | Forward `{ code, remoteVersion, remoteValue }` to `@onewrite/reconciler`. |
| `IDEMPOTENCY_PAYLOAD_MISMATCH` | Same `(scopeId, actionName, operationKey)` reused with different raw input payload. | Generate a fresh `operationKey` for each distinct mutation. |
| `SYNC_TX_ASYNC_FORBIDDEN` | Promise/Thenable returned inside synchronous transaction, rule, guard, or `readEnvelope`. | Move async work to `prepare()` or post-commit `EffectRule`. |
| `UNDECLARED_DERIVE_EMIT` | `phase: "derive"` rule mutated a resource/aspect not declared in `emits`. | Add the target `{ resource, aspects }` to `DeriveAtomicRuleSpec.emits`. |
| `EXACT_LEDGER_OVERFLOW` | Transaction exceeded `maxExactFactsPerTx` (`10,000`) on an exact-audited resource. | Chunk batch writes or set `allowBulkSummary: true` on watching rules. |
| `EFFECT_EXECUTION_FAILED` | `immediate` `EffectRule` (`onFailure: "throw"`) failed after `COMMIT` (`err.committed === true`). | Retry with the **same `operationKey`** to repair effects without re-writing SQL. |

</details>

---

## FAQ

<details>
<summary><strong>Can I use <code>@onewrite/reconciler</code> without <code>@onewrite/core</code>?</strong></summary>

Yes. `@onewrite/reconciler` and `@onewrite/react` have zero dependencies on `@onewrite/core` or SQLite and work with any REST, GraphQL, tRPC, or IPC backend.

</details>

<details>
<summary><strong>Does OneWrite support Postgres or Prisma?</strong></summary>

Not on the write side in `v0.x`. `@onewrite/core` implements synchronous SQLite transactions only. On the frontend, `@onewrite/reconciler` and `@onewrite/react` work with Postgres/Prisma backends over HTTP or RPC.

</details>

<details>
<summary><strong>Can I run <code>@onewrite/core</code> on multiple server instances or serverless?</strong></summary>

No. Monotonic `seq`, the `512`-slot `RingBuffer`, `Singleflight`, and `16ms` coalesced timers live in single-process memory. Deploy `@onewrite/core` in single-process runtimes (Electron/Tauri main process, CLI/Agent daemon, or single-instance Node/Bun server).

</details>

<details>
<summary><strong>Why are transactions synchronous?</strong></summary>

In-process SQLite uses a single writer lock (`BEGIN IMMEDIATE`). Allowing `await` inside the lock stalls every concurrent writer across network delays. Moving async work to pre-lock `prepare()` (with `prepCtx.pin()`) and post-commit `EffectRule` keeps SQLite lock hold times in the microsecond range (~`1.3 µs` shell overhead in `pnpm bench`).

</details>

<details>
<summary><strong>How does it handle Chinese/Japanese/Korean IME input?</strong></summary>

`useSyncedField` freezes debounce and retry timers on `compositionstart`, blocks incoming snapshots from overwriting uncommitted IME text, and reads `e.currentTarget.value` across both Chromium (`input -> compositionend`) and WebKit/Safari (`compositionend -> input`) event orders.

</details>

<details>
<summary><strong>What happens if my cache invalidation (<code>EffectRule</code>) fails?</strong></summary>

With `onFailure: "warn"` (default), it retries (`defaultEffectMaxRetries = 2`), notifies `observer.onEffectError`, and populates `receipt.effectWarnings`. With `onFailure: "throw"` and an `operationKey`, it throws `EFFECT_EXECUTION_FAILED` (`committed: true`); retrying with the same `operationKey` re-runs only the failed `immediate` effects without repeating SQL writes.

</details>

<details>
<summary><strong>How do I prevent cross-tenant access and change-stream leaks?</strong></summary>

Declare mandatory `access` on every action, bind SQL `WHERE tenant_id = ?` directly from `actor.scopeId` inside `createMutators`, and pass `{ scopeId: clientActor.scopeId }` to both `ow.subscribe(listener, { scopeId })` and `ow.getChangesSince(epoch, afterSeq, { scopeId })`.

</details>

<details>
<summary><strong>Is it production ready?</strong></summary>

It is currently experimental (`v0.1.0`)—APIs may change before `1.0`. The repository passes 64 unit, property (`fast-check`), compile-time type (`types.test-d.ts`), and SQLite trigger audit tests (`96.59%` statement / `91.61%` branch coverage) across Node.js and Bun.

</details>

<details>
<summary><strong>How big is it?</strong></summary>

`@onewrite/core` is **10.86 kB** minified + gzipped; `@onewrite/reconciler` is **5.03 kB** minified + gzipped, both with zero external runtime dependencies.

</details>

<details>
<summary><strong>How does it compare to TanStack Query optimistic updates?</strong></summary>

TanStack Query manages server-cache queries and invalidation; `@onewrite/reconciler` manages live input drafts, CJK IME composition freezes, per-row multi-column version chaining, and monotonic `createWatermarkedQueryFn` protection. They are designed to be used together.

</details>

More answers: [`docs/guide/faq.md`](./docs/guide/faq.md).

---

## For AI assistants

Machine-readable context files:
- [`llms.txt`](./llms.txt) — Concise curated index following [llmstxt.org](https://llmstxt.org/).
- [`llms-full.txt`](./llms-full.txt) — Single-file concatenation of guides, package APIs, error codes, and FAQ (`pnpm run docs:llms`).
- [`AGENTS.md`](./AGENTS.md) — Contributor workflow, architectural layer rules, and quality gates for coding agents modifying this repository.

**10 rules when generating OneWrite application code:**
1. **Always declare `access`** on every `defineAction` (`"public"`, `"authenticated"`, `{ roles: [...] }`, or predicate); omitting it fails TypeScript compilation and `verifyActionCatalog`.
2. **Wrap every SQL write in `trackMutator(journal, { run, record })`** and derive recorded facts from authoritative database state (e.g., `SELECT` old parent before `move`, check `Number(res.changes) > 0`).
3. **Never access raw `tx` inside `Action.run`**—`ActionContext` intentionally exposes only `{ mutators, actor, invoke, checkpoint, onRollback }`, and tenant scope must come from `actor.scopeId`.
4. **Never `await` or return Promises inside synchronous boundaries** (`Action.run`, `trackMutator`, `AtomicRule`, `GuardRule`, `AccessPolicy`, or `ow.readEnvelope`).
5. **Never pass an action with `prepare` into `ctx.invoke(subAction, input)`**—nested actions must be synchronous (`THasPrepare = false`).
6. **Keep `serializeKey` strictly immutable** (e.g., `${k.tenantId}:${k.docId}`); keep mutable parent foreign keys like `folderId` as properties on `TKey` for `belongsTo.mapKey`.
7. **Declare every emitted `{ resource, aspects }` in `DeriveAtomicRuleSpec.emits`**; undeclared writes throw `UNDECLARED_DERIVE_EMIT` and roll back.
8. **Make `immediate` `EffectRule` handlers idempotent** (e.g., cache `DEL`), because `EFFECT_EXECUTION_FAILED` retries replay uncompleted effects.
9. **Scope multi-tenant streams** by passing `{ scopeId }` to `ow.subscribe(fn, { scopeId })` and `ow.getChangesSince(epoch, afterSeq, { scopeId })`.
10. **Import only from package root entry points** (`@onewrite/core`, `@onewrite/sqlite`, `@onewrite/testing`, `@onewrite/reconciler`, `@onewrite/react`)—never deep-import `dist/` or `src/`.

---

## Known limitations

1. **Single-process synchronous SQLite only (`v0.x` write side):** `@onewrite/core` does not yet support async Postgres/MySQL/Prisma drivers, multi-replica server clusters, serverless functions, or Cloudflare Durable Objects / D1.
2. **In-memory `512`-slot catch-up window:** Clients disconnected for more than `ringBufferCapacity` (`512`, configurable) commits receive `{ status: "resync_required" }` from `getChangesSince` and must refetch active queries.
3. **WebKit/Safari IME verification:** Cross-browser CJK IME event ordering (`compositionend -> input` vs `input -> compositionend`) is covered by automated jsdom tests and verified interactively in Chromium; manual verification in native macOS/iOS Safari (`WKWebView`) is still recommended before shipping CJK-heavy workflows.
4. **Node `node:sqlite` upstream status:** Node.js `>= 22.13` ships `node:sqlite` unflagged, though Node upstream still labels the module experimental; production deployments requiring an ABI-stable driver can pass `better-sqlite3` or `bun:sqlite` to `createSqliteDriver`.

---

## Roadmap

See the full staged plan in [`docs/design/05-edge-cases-and-verification-matrix.md`](./docs/design/05-edge-cases-and-verification-matrix.md):
- **Stage 0 & v0.1 (Completed):** 5 zero-dependency ESM packages, 38-scenario verification matrix, physical SQLite `TEMP TRIGGER` auditor, and runnable 5,000-cell Vite interactive demo (`examples/virtual-grid-board`).
- **Pre-1.0 Hardening:** Real macOS/iOS Safari (`WKWebView`) manual IME matrix verification and production feedback from desktop SQLite apps.
- **v1.1+ Explorations (Demand-Driven):** Real PGlite/Postgres async Unit-of-Work driver, IPC transport helper, and `StandardJSONSchemaV1` MCP/LLM tool projection.

---

## Development & Contributing

Requires **Node.js `>= 22.13.0`** and **pnpm `>= 10.0.0`**:

```bash
pnpm install        # Install workspace dependencies
pnpm check:dev      # Build + strict typecheck (incl. types.test-d.ts) + boundary/cycle lint + tests
pnpm check:release  # Full release gate: build + typecheck + strict lint + knip + coverage + publint/attw + size
pnpm bench          # Run Unit-of-Work pipeline microbenchmarks
pnpm docs:llms      # Regenerate llms-full.txt from README and docs/guide/*
```

Contributions are welcome! Please read [`CONTRIBUTING.md`](./CONTRIBUTING.md), [`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md), and [`SECURITY.md`](./SECURITY.md). Internal architecture specifications (Chinese) live under [`docs/design/`](./docs/design/README.md).

---

## Acknowledgements

OneWrite's design draws inspiration from **John Ousterhout's** *A Philosophy of Software Design* (deep modules), **Elixir Ash Framework** (declarative action lifecycles), **Go Ent** (explicit actor-bound privacy scopes), **[Standard Schema](https://standardschema.dev/)** (vendor-neutral TypeScript validation), **Aiken, Widom & Hellerstein** (termination and confluence of active database production rules), and **TanStack Query / TanStack DB** (progressive frontend adoption).

## License

[MIT](./LICENSE) © 2026 OneWrite Contributors
