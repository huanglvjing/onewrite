<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="./assets/logo-light.svg" />
    <img alt="OneWrite logo" src="./assets/logo-light.svg" width="280" />
  </picture>
</p>

<h1 align="center">OneWrite</h1>

<p align="center">
  A zero-dependency write shell for SQLite apps and a conflict-aware autosave reconciler for React.<br />
  面向 SQLite 应用的零依赖写操作受控执行壳，以及面向 React 的冲突感知自动保存调和器。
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
  <a href="./README.md">English</a> · <strong>简体中文</strong> · <a href="./docs/guide/getting-started-frontend.md">前端指南 (EN)</a> · <a href="./docs/guide/getting-started-backend.md">后端指南 (EN)</a> · <a href="./docs/design/README.md">五卷架构设计规范</a>
</p>

> [!NOTE]
> 本文档为英文主文档 [`README.md`](./README.md) 的逐章完整中文镜像；如遇措辞歧义，请以英文版 [`README.md`](./README.md) 与源码导出契约为准。

> [!WARNING]
> **当前版本状态**：`experimental (v0.x) — API may change before 1.0`（实验性 `v0.x`，`1.0` 正式版前公开 API 可能调整）。生产环境接入前请先阅读 [OneWrite 适合你吗？](#onewrite-适合你吗) 与 [已知限制](#已知限制known-limitations)。

---

## OneWrite 是什么？

OneWrite 是一组零第三方运行时依赖的 TypeScript 基础包，用于统一规范**本地 SQLite 写操作的工作单元（Unit of Work）执行管线**，以及**前端自动保存输入框在并发刷新下的草稿调和（Draft Reconciliation）**。

整个项目拆分为**零运行时耦合的两半**——你可以只单独安装其中一半，也可以通过纯 JSON 信封将两者组合闭环：

- **写侧执行壳（`@onewrite/core` + `@onewrite/sqlite` + `@onewrite/testing`）**：让每一次写入都经过同一条受控管线——入参校验（`StandardSchemaV1`）、默认拒绝鉴权（Fail-Closed `AccessPolicy`）、按租户隔离的幂等查重（Idempotency）、同步 SQLite `BEGIN IMMEDIATE` / `SAVEPOINT` 事务、四阶段同事务规则（`derive -> version -> audit -> outbox`），以及提交后的缓存失效与冷却合流变更流（Coalesced Change Stream）。
- **读侧草稿调和器（`@onewrite/reconciler` + `@onewrite/react`）**：保护自动保存表单与大表格单元格在后台刷新、中日韩输入法（CJK IME）拼音合成、同一行多列连续编辑及慢读响应乱序到达时不丢草稿、不误报自冲突——**后端技术栈不限**（传统 REST、GraphQL、tRPC、Electron/Tauri IPC 均可直接接入）。

| 包名 | 职责定位 | 运行环境 | 第三方运行时依赖 |
| :--- | :--- | :--- | :---: |
| [`@onewrite/core`](./packages/core/README.md) | 同步工作单元受控执行壳、4×4 闭合净折叠账本、三阶规则引擎 | 单进程 Node.js `>= 22.13` / Bun / Electron 主进程 | `0` |
| [`@onewrite/sqlite`](./packages/sqlite/README.md) | 鸭子类型（Duck-Typed）同步 SQLite 驱动与持久化幂等存储 | `node:sqlite`、`better-sqlite3`、`bun:sqlite` | `0` |
| [`@onewrite/testing`](./packages/testing/README.md) | SQLite `TEMP TRIGGER` 行级对账器、`FakeClock`、目录校验器、ESLint 规则 | 仅限开发与测试环境（`devDependencies`） | `0` |
| [`@onewrite/reconciler`](./packages/reconciler/README.md) | 享元（Flyweight）字段状态机、同行 `EntityCoordinator`、单调读水位追踪器 | 任意浏览器、WebView、Node.js 或 Bun | `0` |
| [`@onewrite/react`](./packages/react/README.md) | React 18/19 Hooks（`useSyncedField`、`useReconcilerSummary`、`useUnsavedGuard`） | React `>= 18.0.0`（可选配合 TanStack Query `>= 5.0`） | `0` |

---

## 交互演示

<p align="center">
  <img src="./assets/demo.gif" alt="左右对比动图：左侧普通受控 React 输入框在 500ms 后台刷新到达时丢失正在输入的中文拼音草稿；右侧 @onewrite/react useSyncedField 保持拼音草稿完好无损，将行基准版本从 v1 静默推进至 v3，并在停手后自动保存为 v4" width="780" />
</p>

**上方动图发生了什么**：用户正在第 1 行（`task:t_1`，初始 `version = 1`）使用中文拼音输入备注，同时后台 AI 任务修改了同一行的邻列（`priority: "normal" -> "urgent"`，将行版本推进至 `v2`、`v3`）。
- **左侧（普通受控 React `<input>`）**：`v2` 刷新快照一到达，`setState` 立刻把输入框重置回 `"原始备注"`，正在拼写尚未选词上屏的拼音瞬间被抹除。
- **右侧（`@onewrite/react` `useSyncedField`）**：同行 `urgent` 状态角标即时更新，而 `isComposing` 冻结保护了正在输入的拼音；由于服务端并未改动 `note` 本列，调和器在后台将 `baseVersion` 静默快进（`1 -> 2 -> 3`），待选词结束停手 800ms 后携带 `expectedVersion: 3` 平滑保存落库为 `v4`，全程零假冲突弹窗。

在本地运行包含 5,000 个单元格压测开关的 Vite 交互工作台：

```bash
pnpm install && pnpm run build
pnpm --filter @onewrite-examples/virtual-grid-board dev
```

---

## 为什么需要 OneWrite？

在桌面工作台与全栈业务应用中，同一批 SQLite 表往往同时暴露给 **UI 界面、后台批处理、CLI 脚本与 AI Agent 工具**（$N$ 个写入口），而每次数据写入又伴随 $M$ 项横切配套义务（租户鉴权、乐观锁版本核验、父级统计重算、审计日志、清缓存、推流广播）。靠开发者或每次新开会话都如同“首日入职新人”的 AI 编码助手手工拼装这 $M$ 个步骤，极易在迭代中漏调。

**未使用 OneWrite 时（每个接口都要靠记忆手写配套仪式）：**

```ts
export async function moveDocHandler(db: SyncSqlDatabase, redis: Redis, ws: WsHub, req: MoveReq) {
  // 下一个接口或 AI 新增工具时，极易漏掉其中一两步且编译器不会报错：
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
  await redis.del([`folder:${oldFolderId}`, `folder:${req.toFolderId}`]); // 漏写？缓存长期脏数据！
  ws.broadcast({ resource: "doc", id: req.docId });                       // 漏写？前端面板不刷新！
}
```

**使用 OneWrite 后（规则在资源图谱上只注册一次，每个 Action 仅表达业务意图）：**

```ts
// 文件夹计数重算、同事务写 audit_logs、提交后清 Redis 与合并广播在启动期围绕 DocRes/FolderRes 声明一次：
export const moveDoc = defineAction<AppEnv>()({
  access: { roles: ["member", "admin"] },
  requireOperationKey: true,
  input: z.object({ docId: z.string(), toFolderId: z.string(), expectedVer: z.number().int() }),
  run: (ctx, input) => ctx.mutators.docs.move(input),
});

// UI、路由与 AI 工具统一调用受控入口，自动继承全套事务与提交后规则：
const receipt = await ow.actions["doc.move"](input, { actor, operationKey });
```

---

## OneWrite 适合你吗？

### ✅ 理想适用场景（Good fit）

- **Electron / Tauri + SQLite 桌面客户端**：UI 面板与内置 AI Agent 并发读写本地库（`better-sqlite3` 或 `node:sqlite`）。
- **本地 AI Agent、MCP Server 与 CLI 守护进程**：运行在 Node.js `>= 22.13` 或 Bun（`bun:sqlite`）上，需要严格幂等、事务审计与确定性副作用。
- **单实例 Node.js / Bun 全栈服务**：采用嵌入式 SQLite（WAL 模式）承载业务写入。
- **重交互 React 18/19 表单与可编辑大表格前端**：存在后台轮询/推送刷新、中文输入法用户或同行多列编辑需求——**无论后端是什么语言或数据库均可独立使用**。

### ⚠️ 首版暂不支持（Not in v1，后续按需演进，不做预先承诺）

- **异步客户端/服务端数据库**（`pg` / Postgres、PGlite、MySQL、异步 Kysely、Prisma `v7.5+`、远程 HTTP `@libsql/client`）。
- **多副本集群部署**（Kubernetes 多 Pod、PM2 cluster）：内存中的 `seq`、`RingBuffer` 与 `Singleflight` 不跨进程共享。
- **Serverless 无状态短函数**（AWS Lambda、Vercel Functions）：HTTP 响应返回后容器冻结可能导致 `16ms` 合流回调丢失。
- **Cloudflare Durable Objects (`SqlStorage`)** 与 **AI/MCP JSON Schema 工具自动投影**（待独立运行时适配器实测后再立项）。

### ❌ 明确不做的边界（Non-goals）

1. **不做 ORM 或运行时 SQL 字符串解析器**：在 `trackMutator` 内照常写原生 SQL 或同步 Drizzle 语句。
2. **不在无交互事务的存储上伪造 ACID**：明确不支持仅提供静态批处理 `db.batch([...])` 的 Cloudflare D1 或无事务 KV。
3. **不做跨天持久化工作流编排引擎**：长耗时分布式 Saga 请选用 Temporal 或 DBOS。
4. **不做富文本字符级 CRDT 或多日离线同步复制引擎**：多人字符级协同请选 Yjs / Loro；全量离线数据库同步请选 Zero / PowerSync。
5. **不使用隐式运行时黑魔法**：不用 `AsyncLocalStorage` 隐式跨调用传事务、不用深层 `Proxy` 劫持 ORM、不用运行时装饰器。

### 部署形态兼容表

| 部署拓扑 | 写侧 (`@onewrite/core` + `sqlite`) | 读侧 (`@onewrite/reconciler` + `react`) | 说明 |
| :--- | :---: | :---: | :--- |
| Electron / Tauri 桌面应用 | ✅ 支持 | ✅ 支持 | 首选全栈协同场景（通过 IPC 桥接）。 |
| 单实例 Node.js (`>= 22.13`) / Bun 服务 | ✅ 支持 | ✅ 支持 | 本地嵌入式 SQLite 开启 `PRAGMA journal_mode = WAL`。 |
| 本地 CLI / AI Agent 守护进程 | ✅ 支持 | 不涉及 | 确定性幂等回执与同事务审计。 |
| 多实例 K8s + Postgres / Prisma REST 或 GraphQL 服务 | ❌ v1 不支持 | ✅ 支持 | 前端单独安装 `@onewrite/reconciler` + `@onewrite/react` 对接现有接口。 |
| Serverless（Lambda / Vercel / Workers + D1） | ❌ 不支持 | ✅ 支持 | 前端调和器正常使用；写侧执行壳依赖单进程长驻内存状态。 |

---

## 快速开始

<details open>
<summary><strong>路径 A：仅前端接入（React 18/19 —— 兼容任意 REST / GraphQL / IPC 后端）</strong></summary>

安装 `@onewrite/reconciler` 与 `@onewrite/react`：

```bash
pnpm add @onewrite/reconciler @onewrite/react
# 或: npm install @onewrite/reconciler @onewrite/react
# 或: yarn add @onewrite/reconciler @onewrite/react
# 或: bun add @onewrite/reconciler @onewrite/react
```

将同一行（`entityKey = "task:42"`）的两个可编辑字段绑定到任意异步保存函数：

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

**后端接口分级最小协议（L1～L3 渐进解锁）：**
- **L1（无版本号基础接口）**：传 `serverVersion={0}` 并返回 `{ newVersion: 0 }`。解锁防轮询吞字、CJK IME 保护、`deferredCanonical` 聚焦防跳光标与 5,000 格享元池。
- **L2（行级版本号 + 普通 HTTP 409）**：返回 `{ newVersion: 6 }` 或抛 `{ status: 409 }`。叠加解锁同行多列 `EntityCoordinator` 串行版本接力，以及邻列升版时的 E1 静默版本快进。
- **L3（结构化冲突载荷）**：版本不匹配时抛 `{ code: "REVISION_CONFLICT", remoteVersion: 6, remoteValue: "服务端当前值" }`。叠加解锁网络在途撞上他人改同行邻列时的透明自动重基，以及同列真冲突三向恢复面板。

</details>

<details>
<summary><strong>路径 B：后端 SQLite 受控写执行壳（Node.js &gt;= 22.13 或 Bun）</strong></summary>

安装 `@onewrite/core`、`@onewrite/sqlite` 与任一实现 `StandardSchemaV1` 的校验库（如 `zod`）：

```bash
pnpm add @onewrite/core @onewrite/sqlite zod
# 或: npm install @onewrite/core @onewrite/sqlite zod
# 或: yarn add @onewrite/core @onewrite/sqlite zod
# 或: bun add @onewrite/core @onewrite/sqlite zod
```

使用 Node.js `>= 22.13.0` 内置的 `node:sqlite` 运行完整受控写管线：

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

**一行替换底层 SQLite 驱动实例（业务代码无需改动）：**
- `better-sqlite3`：`import Database from "better-sqlite3"; const db = new Database("./app.db");`
- `bun:sqlite`：`import { Database } from "bun:sqlite"; const db = new Database("./app.db");`

</details>

**仓库内置完整示例工程：**
- [`examples/virtual-grid-board`](./examples/virtual-grid-board)：可独立启动的 Vite React 应用，演示 5,000 个干净单元格零状态机挂载、同行多列连续编辑、AI 批量改邻列与真冲突一键恢复。
- [`examples/desktop-doc-workspace`](./examples/desktop-doc-workspace)：多租户文档工作台样板，覆盖跨目录移动、文件夹计数自动重算、同事务审计、Redis 缓存清理与 `TEMP TRIGGER` 触发器对账。

---

## 工作原理

### 1. 系统全景架构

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
<summary>展开查看导出 SVG 架构图</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg" />
    <img alt="OneWrite 写侧与读侧全景架构图" src="./assets/architecture-light.svg" width="820" />
  </picture>
</p>

</details>

写侧执行壳与读侧调和器在包依赖层无直接耦合。当两者协同工作时，`@onewrite/core` 在提交后发出携带 `scopeId` 的 `ChangeStreamPacket`，并通过同步 `ow.readEnvelope(readFn)` 生成 `{ epoch, seq, data }` 读快照，供前端 `WatermarkTracker` 做单调防回退核验。

### 2. 写操作完整生命周期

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
<summary>展开查看导出 SVG 写入生命周期时序图</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/write-lifecycle-dark.svg" />
    <img alt="OneWrite 写操作生命周期时序图" src="./assets/write-lifecycle-light.svg" width="820" />
  </picture>
</p>

</details>

管线顺序严格对应 `packages/core/src/onewrite.ts`：① 原始入参哈希在 Schema 默认值转换前计算，防止动态默认值破坏重试一致性；② `AccessPolicy` 在 `StandardSchemaV1` 校验之后运行，确保自定义鉴权谓词拿到强类型入参；③ 所有异步 I/O 均隔离在 `BEGIN IMMEDIATE ... COMMIT` 锁外；④ `EffectRule` 仅在物理 `COMMIT` 成功后触发。

### 3. 字段状态机与同行串行协调器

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
<summary>展开查看导出 SVG 字段状态机图</summary>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./assets/field-state-dark.svg" />
    <img alt="OneWrite 字段草稿状态机状态转移图" src="./assets/field-state-light.svg" width="820" />
  </picture>
</p>

</details>

未编辑的干净单元格在 `ReconcilerStore` 中不分配任何 `FieldStateMachine` 实例。当同一行（共享 `entityKey`）的多个单元格相继变脏时，`EntityCoordinator` 按 FIFO 顺序串行发送保存请求，并将前一列返回的 `newVersion` 自动传递给同行下一列，消除同行多列编辑的自冲突。

---

## 核心概念（术语表）

| 术语 | 所属包 | 一句话定义 |
| :--- | :--- | :--- |
| `Action` (`defineAction`) | `@onewrite/core` | 受控写操作入口，聚合必填 `access`、`StandardSchemaV1` 校验、可选锁外 `prepare` 与同步 `run`。 |
| `ActionContext` | `@onewrite/core` | 传给 `Action.run` 的受限能力上下文（`mutators`、`actor`、`invoke`、`checkpoint`、`onRollback`），不暴露裸 `tx`。 |
| `Mutator` (`trackMutator`) | `@onewrite/core` | 同步仓储写入包装器，将 SQL 执行函数 `run` 与向 `FactJournal` 记账的 `record` 绑定。 |
| `FactJournal` / `ExactFactView` | `@onewrite/core` | 事务内 4×4 闭合净折叠真相账本，保留全量主键与 `detail` 供四阶段 `AtomicRule` 消费。 |
| `CommittedChangeBatch` | `@onewrite/core` | 提交后失效批次，剥离 `detail` 并将单父作用域超过 `64` 条的主键折叠为 `wildcard`。 |
| `Resource` (`defineResource`) | `@onewrite/core` | 数据资源描述符，定义不可变身份键 `serializeKey`、可选 `readVersion`、`belongsTo` 与 `cascadesTo`。 |
| `AtomicRule` | `@onewrite/core` | 同事务同步规则，按确定性拓扑序依次执行 `derive`、`version`、`audit`、`outbox` 四个阶段。 |
| `EffectRule` | `@onewrite/core` | 提交后副作用规则，支持 `immediate`（等待完成后返回回执）与 `coalesced`（首包直发 + `16ms` 合流）。 |
| `GuardRule` & `AccessPolicy` | `@onewrite/core` | 默认拒绝（Fail-Closed）前置鉴权策略与全局门禁规则。 |
| `MutationReceipt` | `@onewrite/core` | 写操作返回回执，含 `data`、`epoch`、`seq`、`entityVersions`、`idempotentReplay`、`effectWarnings` 与 `trace`。 |
| `epoch` / `seq` | `@onewrite/core`, `@onewrite/reconciler` | 进程实例随机纪元 UUID（`epoch`）与单调递增提交序号（`seq`），用于识别重启与丢包。 |
| `ReadEnvelope` | `@onewrite/core`, `@onewrite/reconciler` | 由同步 `ow.readEnvelope(readFn)` 原子采样的读快照信封 `{ epoch, seq, data }`。 |
| `ChangeStreamPacket` | `@onewrite/core`, `@onewrite/reconciler` | 携带 `scopeId` 租户标识的提交后变更流数据包 `{ epoch, scopeId, fromSeq, toSeq, changes }`。 |
| `ReconcilerStore` | `@onewrite/reconciler` | 分离订阅表与懒创建状态机池的外部享元存储，提供引用记忆化的 `getSummary(prefix)`。 |
| `FieldStateMachine` | `@onewrite/reconciler` | 单字段草稿状态机，管理防抖、CJK IME 冻结、指数退避重试与三向冲突状态。 |
| `EntityCoordinator` | `@onewrite/reconciler` | 按 `entityKey` 聚合的单通道 FIFO 串行保存队列，在同行兄弟列之间自动接力行版本号。 |
| `deferredCanonical` | `@onewrite/reconciler` | 聚焦态延迟规范化标记：服务端执行 `trim()` 等改写时推迟到 `blur()` 再更新显示文本，防止光标跳至末尾。 |
| `WatermarkTracker` | `@onewrite/reconciler` | 单调读水位守卫：丢弃比当前已渲染水位 `cachedSeq` 更旧的慢查询回包，同时保证首屏冷缓存正常返回。 |

深入阅读：[`docs/guide/concepts.md`](./docs/guide/concepts.md)。

---

## 确定性保证与工程权衡（Guarantees & trade-offs）

| 保证项 | 代码实现机制 | 代价与使用前提 |
| :--- | :--- | :--- |
| **写锁内零异步挂起** | `Action.run`、`trackMutator`、`AtomicRule` 在类型层与运行时双重拦截 Thenable（`SYNC_TX_ASYNC_FORBIDDEN`）。 | 外部 HTTP / 文件异步 I/O 必须放在锁前 `prepare()` 或提交后 `EffectRule` 中。 |
| **回滚零幽灵广播与零残留派生** | `seq`、`RingBuffer`、`EffectRule` 与 `ow.subscribe` 仅在 `COMMIT` 后运行；嵌套 `checkpoint` / `invoke` 采用 `O(1)` Undo-Log 栈同步回滚账本与 `derive` 增量信号。 | 绕过 `trackMutator` 手写的裸 SQL 不会被账本感知（测试期可通过 `@onewrite/testing` 触发器拦截）。 |
| **提交后 `immediate` 副作用幂等自愈** | `SyncIdempotencyStore` 在事务内落盘 `effects_done = 0`，待 `immediate` 规则完成后更新为 `1`。 | `immediate` 规则自身（如删缓存）需具备可重入幂等性。 |
| **广播体积与内存常驻上界可控** | `CommittedChangeBatch` 剥离 `detail` 并在超 `64` 键时折叠为 `wildcard`；`ExactFactView` 对需精确审计的资源实施 `maxExactFactsPerTx`（`10,000`）上限保护。 | 超大批量单次迁移（单事务超 10,000 行）需分批提交，或在监听规则上显式声明 `allowBulkSummary: true`。 |
| **订阅者与回滚补偿独立故障舱隔离** | `ow.subscribe` 监听器与 `ctx.onRollback` 补偿的同步/异步异常分别独立捕获并上报 `onSubscriberError` / `onRollbackError`，保留原始业务错误。 | 变更流仅存于单进程内存（默认 `512` 槽 `RingBuffer`），落后超过 512 批的客户端将收到 `resync_required` 全量重拉信号。 |

---

## 兼容性矩阵（Compatibility）

状态分级：**✅ 已在 CI / 测试套件实测验证** · **🟡 预期兼容（遵循鸭子类型 / Standard Schema 契约，未在 CI 直接跑）** · **❌ 不支持**

| 组件 / 运行时 | 状态 | 说明 |
| :--- | :---: | :--- |
| **Node.js `22.13+` 与 `24+`** | ✅ 已实测 | CI 矩阵覆盖 Node 22 与 Node 24（本地亦在 Node 26 实跑通过），验证纯 ESM 与 `require(esm)` 双加载。 |
| **Bun `1.4+` 与 `bun:sqlite`** | ✅ 已实测 | CI `verify-bun` 任务原生运行 `bun:sqlite`（覆盖文件 WAL、`SAVEPOINT`、`BigInt` 幂等自愈与定量 TTL 清理）。 |
| **Node 内置 `node:sqlite` (`DatabaseSync`)** | ✅ 已实测 | Node `>= 22.13` 无需 CLI flag 即可使用（注：Node 官方上游仍将其标记为 Experimental）。 |
| **`better-sqlite3`** | 🟡 预期兼容 | 符合 `SyncSqlDatabase`（`exec`、`prepare().run/get/all`）结构化鸭子接口。 |
| **Drizzle ORM（同步 SQLite 模式）** | 🟡 预期兼容 | 可在 `trackMutator` 内基于同一同步 SQLite 连接运行语句。 |
| **Zod `v4` (`^4.6.7`)** | ✅ 已实测 | 全仓单测与示例直接基于 Zod v4 `StandardSchemaV1` 验证。 |
| **Zod `v3.24+` / Valibot `v1+` / ArkType `v2.1.28+`** | 🟡 预期兼容 | 均原生实现 `StandardSchemaV1`（`~standard.validate`）标准接口。 |
| **React `19` (`<StrictMode>`) + TanStack Query `v5`** | ✅ 已实测 | 在 `packages/react/test/react-reconciler.test.tsx` 与 Vite 真实浏览器演示台实测通过。 |
| **React `18`** | 🟡 预期兼容 | `peerDependencies` 支持 `>= 18.0.0`，仅依赖标准 `useSyncExternalStore`。 |
| **Postgres / MySQL / Prisma / Cloudflare D1** | ❌ 不支持 | `v0.x` 写侧仅支持进程内同步 SQLite 事务（前端调和器可通过 HTTP 对接任意数据库后端）。 |

---

## 与替代方案的客观对比（Comparison）

| 技术方案 | 核心强项 | OneWrite 的差异点 | 能否组合使用 |
| :--- | :--- | :--- | :---: |
| **CDC / WAL 订阅**（Debezium、ElectricSQL） | 存储层捕获全部物理写入（含外部 SQL 脚本）。 | OneWrite 负责锁前鉴权/幂等、同事务同步派生，以及返回响应前必须 `await` 完成的强一致清缓存。 | 可以（OneWrite 写 `outbox`，CDC 负责下游投递）。 |
| **原生 SQL Triggers** | 数据库引擎内原子读取 `OLD.*` / `NEW.*`。 | OneWrite 用强类型 TypeScript 编写跨表派生规则，并在 `@onewrite/testing` 中用 `TEMP TRIGGER` 自动对账。 | 可以。 |
| **ORM Query Hooks**（Prisma `$extends`） | 轻量级单语句拦截。 | 单语句钩子在多步事务中途触发易产生回滚脏通知，且无法对整笔工作单元做 4×4 净效果折叠。 | 可以（在 `trackMutator` 内调 ORM）。 |
| **TanStack Query 乐观更新** | 服务端查询缓存、分页与失效重拉。 | `@onewrite/reconciler` 聚焦输入框/单元格微交互：CJK IME 保护、`deferredCanonical` 防跳光标、同行多列串行与单调读水位。 | 推荐组合使用。 |
| **全量本地优先同步引擎**（Zero、LiveStore） | 客户端完整副本查询与多日离线持久化。 | `@onewrite/reconciler`（`5.03 kB`）无需架设同步网关或改造事件溯源后端，直接挂载到存量 REST/IPC 接口。 | 按架构二选一。 |
| **CRDT 协同库**（Yjs、Loro） | 字符级多人实时富文本协同与离线分支合并。 | OneWrite 面向结构化表单与关系型数据表格单元格，无 CRDT 历史文档体积开销。 | 可以（正文用 Yjs，属性表单/表格用 OneWrite）。 |

详细对比：[`docs/guide/comparison.md`](./docs/guide/comparison.md)。

---

## 子包矩阵（Packages）

体积数据由 `pnpm size`（`size-limit`，minified + gzipped，包含全部运行时依赖，测量版本 `v0.1.0`）实测得出：

| 包名 | 版本 | Min + Gzip 体积 | 一句话说明 | 文档 |
| :--- | :---: | :---: | :--- | :---: |
| `@onewrite/core` | `0.1.0` | **10.86 kB**（上限 `12 kB`） | 同步工作单元受控执行壳、4×4 净折叠账本与三阶规则引擎 | [README](./packages/core/README.md) |
| `@onewrite/sqlite` | `0.1.0` | ~2.0 kB + `core` | 鸭子类型同步 SQLite 驱动与持久化幂等存储 | [README](./packages/sqlite/README.md) |
| `@onewrite/testing` | `0.1.0` | 仅开发/测试期使用 | `TEMP TRIGGER` 物理对账器、`FakeClock`、目录校验器与 ESLint 规则 | [README](./packages/testing/README.md) |
| `@onewrite/reconciler` | `0.1.0` | **5.03 kB**（上限 `6 kB`） | 实体级串行协调字段状态机、享元存储池与单调读水位追踪器 | [README](./packages/reconciler/README.md) |
| `@onewrite/react` | `0.1.0` | ~2.1 kB + `reconciler` | React 18/19 Hooks、跨浏览器 CJK IME `inputProps` 与查询水位包装器 | [README](./packages/react/README.md) |

---

## 错误码速查（Error codes）

写侧抛出的所有标准错误均可通过 `OneWriteError.is(err)` 识别。完整属性说明及 `@onewrite/testing` 的 6 项对账错误码见 [`docs/guide/errors.md`](./docs/guide/errors.md)。

<details>
<summary><strong>展开查看全部 18 项 <code>OneWriteError.Code</code> 错误码</strong></summary>

| `OneWriteError.Code` | 触发时机 | 典型处理方式 |
| :--- | :--- | :--- |
| `INVALID_CONFIG` | `limits` 参数非法、SQL 标识符不合规、WAL 核验失败或 `verifyActionCatalog` 发现漏配 `access`。 | 启动期修正配置项或表名/保存点前缀。 |
| `CYCLE_DETECTED` | 资源依赖边或 `AtomicRule` 依赖图存在环路。 | 解除循环 `emits -> watch` / `after` 依赖，同资源多步派生使用 `watchAspects`。 |
| `CASCADE_DEPTH_EXCEEDED` | `derive` 阶段达到 `limits.maxCascadeDepth`（默认 `4`）轮后仍有待触发的下游 `derive` 规则。 | 事务已自动回滚；简化派生链深度或调大 `maxCascadeDepth`（上限 `16`）。 |
| `INVALID_FACT_TRANSITION` | 同事务同一键出现非法序列（`create -> create`、`update -> create`、`delete -> update/move/delete` 或 `move` 改变了 `serializeKey`）。 | 修正 `trackMutator.record`，使其如实反映数据库行状态变化。 |
| `NESTED_PREPARE_FORBIDDEN` | 在 `ctx.invoke(subAction)` 中调用了带异步 `prepare()` 的子动作。 | 异步 `prepare()` 仅放在最外层根 Action 上。 |
| `READONLY_MODE` | 实例处于 `ow.setSystemState("readonly")` 只读态时发起写入。 | 前端提示只读状态，恢复 `"normal"` 后再提交。 |
| `MAINTENANCE_MODE` | 实例处于 `ow.setSystemState("maintenance")` 维护态时发起写入。 | 等待维护态结束后重试。 |
| `DRAINING` | 调用 `ow.drain()` 进入停机排空后收到新写入请求。 | 停机前先关闭上游流量入口再调 `ow.drain()`。 |
| `VALIDATION_ERROR` | `StandardSchemaV1` 校验未通过、缺失必填 `operationKey` 或入参含循环引用。 | 修正入参结构或补传 `meta.operationKey`。 |
| `FORBIDDEN` | 默认拒绝 `AccessPolicy` 或 `GuardRule` 拒绝了当前 `actor`。 | 检查登录态、`actor.role` 与 `actor.scopeId`。 |
| `NOT_FOUND` | 仓储调用 `OneWriteError.notFound(resource, key)`。 | 按资源不存在（404）处理并刷新列表。 |
| `PREPARE_TIMEOUT` | 异步 `prepare()` 超过 `defaultPrepareTimeoutMs`（`30_000` ms）或外部 `signal` 中止。 | 检查外部接口耗时或调整 `limits.defaultPrepareTimeoutMs`。 |
| `REVISION_CONFLICT` | `prepCtx.pin` 或 `OneWriteError.revisionConflict` 检测到乐观锁版本不匹配。 | 将 `{ code, remoteVersion, remoteValue }` 透传给前端调和器自动重基或展示冲突。 |
| `IDEMPOTENCY_PAYLOAD_MISMATCH` | 同一 `(scopeId, actionName, operationKey)` 在有效期内携带了不同入参重试。 | 为每次独立的业务写入生成唯一 `operationKey`。 |
| `SYNC_TX_ASYNC_FORBIDDEN` | 在同步事务、规则、门禁或 `ow.readEnvelope` 内返回了 Promise/Thenable。 | 将异步调用移至锁前 `prepare()` 或提交后 `EffectRule`。 |
| `UNDECLARED_DERIVE_EMIT` | `phase: "derive"` 规则修改了未在其 `emits` 白名单中声明的资源或切面。 | 在 `DeriveAtomicRuleSpec.emits` 中补全目标 `{ resource, aspects }`。 |
| `EXACT_LEDGER_OVERFLOW` | 单事务触碰的独立实体键数超过 `maxExactFactsPerTx`（`10,000`）且存在需精确明细的 `AtomicRule`。 | 将大批量写入分块提交，或为监听规则开启 `allowBulkSummary: true`。 |
| `EFFECT_EXECUTION_FAILED` | `immediate` 规则（`onFailure: "throw"`）在 `COMMIT` 成功后失败（`err.committed === true`）。 | 使用**相同 `operationKey`** 重试，内核会自动跳过 SQL 写入并仅补跑未完成的 `immediate` 副作用。 |

</details>

---

## 常见问题（FAQ）

<details>
<summary><strong>可以不装 <code>@onewrite/core</code>，只在前端单独使用 <code>@onewrite/reconciler</code> 吗？</strong></summary>

可以。`@onewrite/reconciler` 与 `@onewrite/react` 对 `@onewrite/core` 和 SQLite 没有任何依赖，可直接接入任意 REST、GraphQL、tRPC 或 IPC 后端。

</details>

<details>
<summary><strong>OneWrite 支持 Postgres 或 Prisma 吗？</strong></summary>

`v0.x` 写侧不支持。`@onewrite/core` 首版仅实现经过真实 SQLite 引擎验证的同步工作单元驱动。前端 `@onewrite/reconciler` 与 `@onewrite/react` 则可以通过 HTTP/RPC 对接 Postgres / Prisma 后端。

</details>

<details>
<summary><strong>可以在多副本服务集群或 Serverless 函数里运行 <code>@onewrite/core</code> 吗？</strong></summary>

不可以。单调递增的 `seq`、`512` 槽 `RingBuffer`、`Singleflight` 与 `16ms` 合流定时器均保存在单进程内存中。请将 `@onewrite/core` 部署在单进程长驻环境（Electron/Tauri 主进程、CLI/Agent 守护进程或单实例 Node/Bun 服务）。

</details>

<details>
<summary><strong>为什么事务内部强制要求同步执行？</strong></summary>

进程内 SQLite 采用单写者锁（`BEGIN IMMEDIATE`）。若允许在写锁内 `await` 网络请求，单条慢请求就会阻塞整个进程的所有其他写入并引发 `SQLITE_BUSY`。将异步 I/O 移到锁前 `prepare()`（配 `prepCtx.pin()` 版本核验）与提交后 `EffectRule`，可使写锁占用保持在微秒级（`pnpm bench` 实测执行壳自身均值开销约 `1.3 µs`）。

</details>

<details>
<summary><strong>它是如何处理中文/日文/韩文输入法（IME）拼音合成的？</strong></summary>

`useSyncedField` 在 `compositionstart` 时冻结防抖与重试计时器，阻止后台推送快照覆盖尚未选词上屏的拼音文本，并在 `onChange` 与 `onCompositionEnd` 中统一读取 `e.currentTarget.value`，兼容 Chromium（`input -> compositionend`）与 WebKit/Safari（`compositionend -> input`）两种事件顺序。

</details>

<details>
<summary><strong>如果提交后的清缓存规则（<code>EffectRule</code>）执行失败会怎样？</strong></summary>

默认 `onFailure: "warn"` 会自动重试（`defaultEffectMaxRetries = 2`）、上报 `observer.onEffectError`，并在回执的 `effectWarnings` 中返回告警；若配置 `onFailure: "throw"` 且携带了 `operationKey`，则抛出 `EFFECT_EXECUTION_FAILED`（`committed: true`），调用方用同一 `operationKey` 重试即可仅补跑失败的清缓存逻辑而不重复写库。

</details>

<details>
<summary><strong>如何确保多租户数据与变更流隔离？</strong></summary>

每个 Action 强制声明 `access` 策略；`createMutators` 直接绑定已认证的 `actor.scopeId` 作为 SQL `WHERE tenant_id = ?` 条件；订阅与重连补拉时向 `ow.subscribe(fn, { scopeId })` 和 `ow.getChangesSince(epoch, afterSeq, { scopeId })` 传入当前客户端的 `scopeId`。

</details>

<details>
<summary><strong>现在可以直接上生产环境吗？</strong></summary>

当前为实验性版本（`v0.1.0`），`1.0` 前 API 可能发生调整。代码库已通过 Node.js 与 Bun 下的 64 项单测、`fast-check` 属性测试、`types.test-d.ts` 类型测试及 SQLite 临时触发器物理对账测试（语句覆盖率 `96.59%`，分支覆盖率 `91.61%`）。

</details>

<details>
<summary><strong>包体积有多大？</strong></summary>

经 `pnpm size`（`size-limit` minified + gzipped）实测：`@onewrite/core` 为 **10.86 kB**，`@onewrite/reconciler` 为 **5.03 kB**，均无任何外部运行时依赖。

</details>

<details>
<summary><strong>和 TanStack Query 的乐观更新有什么区别？</strong></summary>

TanStack Query 管理服务端查询缓存与列表重拉；`@onewrite/reconciler` 管理输入框与单元格草稿、中文输入法冻结、同行多列串行接力及 `createWatermarkedQueryFn` 单调读水位防回退。两者定位互补，推荐搭配使用。

</details>

更多问答详见：[`docs/guide/faq.md`](./docs/guide/faq.md)。

---

## 面向 AI 编程助手的指引（For AI assistants）

AI 友好索引文件：
- [`llms.txt`](./llms.txt) —— 遵循 [llmstxt.org](https://llmstxt.org/) 规范的精选文档导航索引。
- [`llms-full.txt`](./llms-full.txt) —— 单文件完整拼接版指南、API 速查、错误码与 FAQ（通过 `pnpm run docs:llms` 自动生成）。
- [`AGENTS.md`](./AGENTS.md) —— 面向参与本仓库开发的 AI Agent 的命令、分层规则与门禁约束。

**AI 生成 OneWrite 业务代码时必须遵守的 10 条规则：**
1. **每个 `defineAction` 必须显式声明 `access`**（`"public"`、`"authenticated"`、`{ roles }` 或鉴权函数）。
2. **所有数据库写入必须包裹在 `trackMutator(journal, { run, record })` 内**，且 `record` 必须基于数据库真实查得/修改的状态（如 `move` 前先 `SELECT` 真实旧目录、核验 `Number(res.changes) > 0`）。
3. **禁止在 `Action.run` 中访问裸 `tx`**——`ActionContext` 仅暴露 `{ mutators, actor, invoke, checkpoint, onRollback }`，租户条件统一从 `actor.scopeId` 注入。
4. **严禁在同步边界内 `await` 或返回 Promise**（包括 `Action.run`、`trackMutator`、`AtomicRule`、`GuardRule`、`AccessPolicy` 与 `ow.readEnvelope`）。
5. **严禁向 `ctx.invoke(subAction, input)` 传入带 `prepare` 的动作**（被嵌套调用的子动作必须满足 `THasPrepare = false`）。
6. **`serializeKey` 只能包含不可变主键字段**（如 `${k.tenantId}:${k.docId}`），可变外键（如 `folderId`）作为 `TKey` 对象属性保留供 `belongsTo.mapKey` 提取。
7. **`phase: "derive"` 规则必须在 `emits` 中完整声明所有可能写出的 `{ resource, aspects }`**，越界写入会立即抛 `UNDECLARED_DERIVE_EMIT` 回滚。
8. **`immediate` 模式的 `EffectRule` 必须实现为幂等操作**（如 `redis.del`），以支持 `EFFECT_EXECUTION_FAILED` 后的同键自愈重放。
9. **多租户变更流转发必须传入 `{ scopeId }`**：使用 `ow.subscribe(fn, { scopeId })` 与 `ow.getChangesSince(epoch, afterSeq, { scopeId })`。
10. **仅从各子包根入口导入**（`@onewrite/core`、`@onewrite/sqlite`、`@onewrite/testing`、`@onewrite/reconciler`、`@onewrite/react`），禁止深层导入 `src/` 或 `dist/`。

---

## 已知限制（Known limitations）

1. **写侧首版仅限单进程同步 SQLite**：`@onewrite/core` `v0.x` 暂不支持异步 Postgres/MySQL/Prisma 驱动、多副本集群、Serverless 短函数及 Cloudflare Durable Objects / D1。
2. **内存 `512` 槽补拉窗口**：断线期间若后端累计提交超过 `ringBufferCapacity`（默认 `512`）批，`getChangesSince` 将返回 `{ status: "resync_required" }` 引导客户端全量重拉活跃查询。
3. **WebKit / Safari 原生输入法手工验证**：Chromium 与 WebKit 的 `compositionend` 事件序差异已由自动化测试及 Chromium 真实浏览器会话覆盖；针对重度中日韩输入场景，上线前仍建议在原生 macOS/iOS Safari（`WKWebView`）做一轮实机验收。
4. **Node `node:sqlite` 上游实验性标记**：Node.js `>= 22.13` 已默认开放 `node:sqlite`，但 Node 官方文档仍标注其为 Experimental；对原生驱动 ABI 稳定性有严格要求的生产环境可向 `createSqliteDriver` 传入 `better-sqlite3` 或 `bun:sqlite`。

---

## 演进路线图（Roadmap）

完整分期规划详见 [`docs/design/05-edge-cases-and-verification-matrix.md`](./docs/design/05-edge-cases-and-verification-matrix.md)：
- **Stage 0 & v0.1（已完成）**：5 个零依赖纯 ESM 核心包、38 项边界场景测试矩阵、SQLite `TEMP TRIGGER` 物理对账器，以及可独立运行的 5,000 单元格 Vite 演示台（`examples/virtual-grid-board`）。
- **1.0 正式版打磨**：补充原生 macOS/iOS Safari（`WKWebView`）输入法实机矩阵验证，收集桌面 SQLite 应用生产反馈并冻结公开 API。
- **v1.1+ 按需扩展（需求驱动）**：引入真实 PGlite / Postgres 靶标孵化异步工作单元驱动、桌面 IPC 传输桥与基于 `StandardJSONSchemaV1` 的 MCP / AI 工具投影层。

---

## 本地开发与贡献指南

开发环境需 **Node.js `>= 22.13.0`** 与 **pnpm `>= 10.0.0`**：

```bash
pnpm install        # 安装全部工作区依赖
pnpm check:dev      # 日常迭代门禁：构建 + 严格类型检查 (含 types.test-d.ts) + 分层防环 Lint + 全量测试
pnpm check:release  # 封版准入门禁：构建 + 类型检查 + 严格 Lint + knip + 覆盖率 + publint/attw + 体积卡点
pnpm bench          # 运行写侧执行壳微基准测试
pnpm docs:llms      # 从 README 与 docs/guide/* 重新生成 llms-full.txt
```

欢迎提交 Issue 与 PR！参与贡献前请阅读 [`CONTRIBUTING.md`](./CONTRIBUTING.md)、[`CODE_OF_CONDUCT.md`](./CODE_OF_CONDUCT.md) 与 [`SECURITY.md`](./SECURITY.md)。中文五卷内部架构设计规范位于 [`docs/design/`](./docs/design/README.md)。

---

## 致谢（Acknowledgements）

OneWrite 的架构设计汲取了 **John Ousterhout**《软件设计哲学》（深模块设计原则）、**Elixir Ash Framework**（声明式动作生命周期）、**Go Ent**（显式 `Actor` 作用域绑定）、**[Standard Schema](https://standardschema.dev/)**（零依赖通用校验契约）、**Aiken, Widom & Hellerstein**（主动数据库产生式规则的终止性与合流性理论）以及 **TanStack Query / TanStack DB**（低侵入渐进式前端接入）的思想精华。

## 开源协议（License）

[MIT](./LICENSE) © 2026 OneWrite Contributors
