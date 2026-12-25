# 第一卷：痛点定位、单进程边界、CDC 对比与兼容性实证

---

## 一、 核心问题与首版（v1）聚焦策略

### 1. 真实痛点：$O(N \times M)$ 横切写义务漏调与前端表格并发冲突

在富交互桌面客户端（如 Electron / Tauri + SQLite 工作台）或单实例全栈业务应用中，同一份业务数据往往同时暴露给 **UI 面板、内置 AI Agent 工具、批处理脚本与外部接口** 等 $N$ 个写入口，而每次数据变更又伴随 $M$ 类横切配套义务：
1. **准入门禁**：默认拒绝（Fail-Closed）鉴权、租户/工作区作用域绑定、维护/只读态拦截、并发单飞与幂等查重。
2. **事务内强一致派生**：父级统计重算、乐观锁版本号递增、合规审计落盘、发件箱（Transactional Outbox）写入。
3. **提交后外部同步**：同步清理强一致缓存（如 Redis / 内存派生视图）、合并推送前端变更通知（回滚时绝不能误发）。

缺乏统一工作单元执行壳时，这 $N \times M$ 个触点只能靠开发者或每次新开会话都如同“首日入职新人”的 AI Coding Agent 凭记忆手工调用，漏调率极高；而在前端侧，大表格与表单在后台高频写入推送下极易发生**中文拼音或未保存草稿被快照刷新抹掉**，以及**同一行连续编辑多个单元格时自己与自己的行版本号冲突**的问题。

### 2. 首版部署模型划界（拒绝预埋无真实驱动支撑的死代码）

遵循“做一期、实测一期、零空转分支”的工程准则，OneWrite 首版（v1）对写侧与读侧的部署边界做如下清晰划分：

| 模块层 | 首版（v1）支持范围 | 首版明确不覆盖的范围（留待 v1.1+ 连同真实驱动立项） |
| :--- | :--- | :--- |
| **前端读侧与草稿调和层**<br>(`@onewrite/reconciler` + `@onewrite/react`) | **🟢 任意前端架构通用**：完全不依赖后端使用 `@onewrite/core`，无论后端是传统 REST、GraphQL、tRPC、Serverless 还是 Electron IPC，均可独立接入使用。 | 不做跨端离线长分支自动合并与富文本字符级 CRDT。 |
| **后端写侧工作单元执行壳**<br>(`@onewrite/core` + `@onewrite/sqlite` + `@onewrite/testing`) | **🟢 单进程 / 单协调节点长驻运行时 + 同步 SQLite 事务存储**：Electron / Tauri 桌面主进程、本地 AI Agent / CLI 守护进程、单实例 Node.js / Bun 全栈服务。此场景下每一行内核代码均由真实 SQLite 驱动完整覆盖。 | • **多副本共享数据库集群**（如 K8s 多 Pod + Postgres 异步连接）：内存 `seq`、`RingBuffer` 与 `Singleflight` 不跨进程共享；<br>• **Serverless 无状态短函数**（Lambda / Vercel）：响应返回后进程即冻结会导致 `16ms` 合流窗口与后台重试丢失。<br>*(v1 内核不提前编写仅靠 Mock 测试的异步事务驱动分支。)* |

---

## 二、 理论基础与现有技术路线（CDC / 数据库触发器 / ORM 钩子）对比

### 1. 核心理论依据
1. **深模块设计原则**（John Ousterhout, *A Philosophy of Software Design*, 2018）：通过极窄接口封装事务、幂等、派生、缓存清理与草稿调和状态机，拒绝空壳透传。
2. **隐式配对偏离统计**（Dawson Engler et al., *"Bugs as Deviant Behavior"*, ACM SOSP 2001）：手工维护“写库后必调通知”的隐式配对随代码规模增长必现漏调缺陷。
3. **受限能力传递**（Mark S. Miller, *Robust Composition*, 2006）：业务 `Action.run` 上下文不暴露裸数据库事务 `tx`，仅提供绑定了已认证 `actor.scopeId` 与账本的 `ctx.mutators`（辅以 ESLint 静态守卫限制仓储外直连数据库）。
4. **内外数据分离**（Pat Helland, CIDR 2005；Martin Kleppmann, *DDIA*, 2017）：严格区分事务锁内的精确真相账本与提交后面向外部缓存/UI 的脱敏压缩批次。
5. **主动数据库规则的终止性与可预测性**（Aiken, Hellerstein & Widom, *"Behavior of Database Production Rules"*, ACM SIGMOD 1992；及 *"Static Analysis Techniques for Predicting the Behavior of Active Database Rules"*, ACM TODS 1995）：**Tarjan 无环检测仅保证终止性（Termination）**；为保证执行顺序确定可复现，同阶段并发规则通过 Kahn 算法施加**确定性全序拓扑排序（按显式 `after` 依赖 + `rule.id` 字典序打破平局）**。

### 2. 与数据库触发器、CDC 及 ORM Query Hooks 的客观对比

| 技术路线 | 天然强项 | 无法单独解决的工程盲区 | OneWrite 的定位与结合方式 |
| :--- | :--- | :--- | :--- |
| **CDC / WAL 订阅 / `LISTEN/NOTIFY`**<br>(Debezium / Electric / Supabase) | 存储层全量物理捕获，手敲裸 SQL 也不会漏掉变更事件。 | 1. **纯异步事后通知**：无法在接口返回 `200 OK` 前同步 `await redis.del()`（紧接着重查仍读到旧缓存）；<br>2. **无法在事务内阻断或同步派生**：不能在原事务内原子重算业务聚合或因规则失败回滚原写入；<br>3. **缺失应用层上下文**：WAL 行变更不含当前 `Actor`、`operationKey` 与 `ExecutionMode`。 | OneWrite 负责事务前门禁、事务内派生/审计与提交后同步清缓存，并可在事务内写入 `Outbox` 表交由下游消息管道分发。 |
| **原生 SQL Triggers** | 同事务原子执行，直接读取 `OLD.*` 与 `NEW.*` 物理列值，不受入参欺骗。 | 复杂跨表领域规则难以用纯 SQL 维护与类型检查，且触发器无法安全执行提交后外部网络/IPC 调用。 | `@onewrite/testing` 在测试期自动注入 SQLite `TEMP TRIGGER` 捕获 `OLD/NEW` 物理快照，在 `onBeforeCommit` 钩子中反向校验 `mutators` 零漏记、零错记。 |
| **ORM Query Hooks**<br>(Prisma `$extends` / Drizzle 拦截) | 贴近 TypeScript 代码层，接入轻量。 | **拦截粒度是“单条语句”而非“整个工作单元提交点”**：事务执行 10 条语句后在第 11 条回滚，单语句钩子若提前发通知会造成脏广播，也无法对同事务多次修改做净效果折叠。 | OneWrite 架在 ORM 之上：仓储内部照常用 Drizzle / SQLite 写语句，由 OneWrite 接管工作单元聚合与提交后分发。 |

---

## 三、 生态兼容性实证矩阵（截至 2026-12）

按首版真实交付与后续扩展分为四级：**🟢 v1 原生支持** | **🟡 架构预留（v1.1+ 按需扩展）** | **🟠 受限待实测** | **🔴 明确不支持**

| 生态组件 | 等级 | 真实技术事实与约束 | OneWrite 策略 |
| :--- | :---: | :--- | :--- |
| **`node:sqlite` / `better-sqlite3` / `bun:sqlite`** | 🟢 | Node 22.13+ 与 Node 24 LTS **无需 CLI flag 即可直接导入 `node:sqlite` (`DatabaseSync`)**（Node 官方标记仍为 Experimental；对稳定性敏感的生产环境可无缝传同鸭子接口的 `better-sqlite3` 或 `bun:sqlite`）。需统一抹平三处差异：① `bun:sqlite` `.get()` 未命中返 `null`；② `undefined` 绑定参数在 Node/better-sqlite3 抛错；③ `node:sqlite` 不支持裸 `DELETE ... LIMIT ?`（须用 `WHERE rowid IN (SELECT ... LIMIT ?)`）。 | **v1 核心交付（`@onewrite/sqlite`）**。零外部依赖鸭子类型，不绑任何 C++ 二进制包。 |
| **Drizzle ORM（SQLite 同步模式）** | 🟢 | 绑定本地 SQLite 时提供同步事务句柄，可直接包入 `SyncUnitOfWorkDriver`。 | v1 原生兼容。 |
| **Zod (v3.24+ / v4) / Valibot (v1+) / ArkType (v2.1.28+)** | 🟢 | 均原生实现 `StandardSchemaV1`（`~standard.validate`）。 | v1 原生兼容，零运行时校验库锁定。 |
| **React 18 / 19 + TanStack Query v5 / SWR** | 🟢 | 基于内置 `useSyncExternalStore`；纯内核 `@onewrite/reconciler` 暴露框架无关 `{ subscribe, getSnapshot }`。 | **v1 核心交付（`@onewrite/reconciler` + `@onewrite/react`）**。 |
| **Postgres / PGlite / Kysely / Prisma v7.5.0+** | 🟡 | 异步交互事务，开启保存点派生独立子句柄 `nestedTx`（Prisma v7.5.0+ 支持嵌套 `$transaction` 保存点，v5/v6 不支持）。 | 留待 v1.1 引入 `@electric-sql/pglite` 真机测试靶标时再扩展异步驱动接口。 |
| **MCP / OpenAI Strict 工具投影** | 🟡 | 依赖 `StandardJSONSchemaV1`（Zod v4.2+ / ArkType v2.1.28+ 原生支持，Valibot 需配 `@valibot/to-json-schema`）及可选字段 `null <-> undefined` 双向清洗。 | 留待后续按需孵化 `@onewrite/ai`。 |
| **Cloudflare Durable Objects (`SqlStorage`)** | 🟠 | 禁裸 `BEGIN / SAVEPOINT / PRAGMA`，强制用 `storage.transactionSync(fn)`；官方公开文档未明确承诺嵌套 `transactionSync` 局部回滚语义。 | 移出 v1；后续立项前须先在 `workerd` 完成原型实测。 |
| **Cloudflare D1** | 🔴 | 仅支持静态数组 `db.batch([...])`，物理不支持交互式读写事务。 | **明确不支持**，绝不伪造事务保证。 |

---

## 四、 全球标杆参照与五条“坚决不做”红线

- **核心借鉴**：吸收 Elixir **`Ash Framework`** 的三段式动作生命周期、Go **`Ent`** 的显式 `Actor` 作用域绑定、**`Standard Schema`** 零依赖契约，以及 **`TanStack DB`** 的渐进式低侵入理念（避免 Zero / LiveStore 对后端同步基建或事件溯源改造的重耦合）。
- **五条“坚决不做”红线**：
  1. 不做 ORM、Query Builder 或运行时 SQL 字符串解析器；
  2. 不在无交互式事务的存储（如 D1）上伪造 ACID 语义；
  3. 不做跨天长耗时工作流持久化编排引擎（属于 Temporal / DBOS 范畴）；
  4. 不做多端离线分支冲突引擎或富文本字符级 CRDT（属于 Yjs / Loro / Zero 范畴）；
  5. 不使用隐式全局状态魔法（不用 `AsyncLocalStorage` 隐式跨调用吸附事务、不用深层 `Proxy` 劫持 ORM、不用运行时装饰器）。
