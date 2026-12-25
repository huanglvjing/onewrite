# OneWrite (`@onewrite/*`) 架构与工程规范文档库

> 零运行时第三方依赖的 TypeScript **写操作工作单元托管壳**与**前端实体/字段草稿调和套件**。

本目录收录 `OneWrite` 首版（v1）定稿的五卷架构规范。为确保工程可交付性、消除未经真实数据库验证的空转分支，首版范围严格聚焦于**两套零耦合、可完全独立使用的核心层（共 5 个包）**：
1. **写侧受控执行壳**（`@onewrite/core` + `@onewrite/sqlite` + `@onewrite/testing`）：**首版专为“单进程/单协调节点 + 同步事务存储（SQLite）”设计**——对外统一返回 `Promise<MutationReceipt>`（支持锁外异步 `prepare` 与提交后异步 `await redis.del()`），事务锁内严格同步执行，内置默认拒绝鉴权、4×4 闭合净折叠账本、四阶段同事务规则与提交后双通道规则。
2. **读侧实体与字段调和器**（`@onewrite/reconciler` + `@onewrite/react`）：**与后端零耦合**，可独立安装于任意前端工程（对接传统 REST / GraphQL / IPC 均可），解决大表格同行多列连续编辑自冲突、后台刷新吞字、中文输入法（IME）跨浏览器事件序保护、虚拟滚动卸载保活与单调读水位防回退。

> **关于首版部署边界与后续扩展的诚实声明**：
> - **v1 支持的写侧部署拓扑**：单进程 / 单协调节点长驻运行时（Electron / Tauri 桌面主进程、本地 AI Agent / CLI 守护进程、单实例 Node.js / Bun 服务）+ 同步 SQLite 驱动。
> - **v1 明确不覆盖的写侧拓扑**：多副本共享数据库集群（K8s 多 Pod + Postgres）与无状态短生命周期函数（Serverless / Lambda / Vercel，响应返回后容器冻结会导致 `16ms` 合流定时器丢失）**不在 v1 `@onewrite/core` 中预埋未实测的异步驱动代码**，留待 v1.1 引入真实 Postgres / PGlite 驱动时一并立项验证。前端 `@onewrite/reconciler` 与 `@onewrite/react` 不受后端部署形态限制，任意环境通用。

---

## 一、 系统全景架构图

```mermaid
flowchart TB
  subgraph Callers["1. 调用入口 (对外统一异步调用 await ow.actions.*)"]
    UI["桌面 IPC / Web 路由 / Server Handler"]
    Agent["内置 AI Agent / 批处理脚本"]
  end

  subgraph Core["2. 写侧受控执行壳 (@onewrite/core · 0 第三方依赖 · 纯 ESM)"]
    Gate["前置门禁 (严格顺序): ① 运行态检查 -> ② StandardSchemaV1 入参校验 -> ③ Fail-Closed AccessPolicy & Guard -> ④ 租户复合幂等快查"]
    Prep["可选锁外准备槽: prepare() 异步外部 I/O + prepCtx.pin() 版本钉扎 (禁止被嵌套 invoke)"]

    subgraph Tx["同步原子工作单元边界 (BEGIN IMMEDIATE ... COMMIT · 锁内严禁异步)"]
      Ctx["受限上下文 ctx.{mutators, actor, invoke, checkpoint, onRollback} (不暴露裸 tx，租户由 actor.scopeId 注入)"]
      Exact["第一层真相账本 ExactFactView: 4x4 闭合 (op, initialKey, key) 净折叠代数 · 非法转移抛错 · 保留 detail"]
      Atomic["四阶段 AtomicRule (确定性字典序拓扑): ① derive(受限白名单) -> ② version -> ③ audit -> ④ outbox + 幂等落盘 -> onBeforeCommit"]
    end

    Batch["第二层压缩失效批次 CommittedChangeBatch (携带 scopeId · 剥离 detail · >64 条折叠 WILDCARD)"]
    Ring["512 槽位 RingBuffer {epoch, seq, scopeId} (COMMIT 成功后同步写入)"]
    EffImm["EffectRule (immediate): await 删净缓存后返回 Receipt · onFailure: warn|throw"]
    EffCoal["EffectRule (coalesced) & subscribe({scopeId}): 按租户隔离 16ms 冷却合流 · 独立故障舱隔离"]
  end

  subgraph Storage["3. 本地同步存储驱动与物理对账测试层 (v1 核心交付)"]
    SQLite["@onewrite/sqlite (node:sqlite / better-sqlite3 / bun:sqlite 鸭子接口)"]
    Test["@onewrite/testing (onBeforeCommit + TEMP TRIGGER OLD/NEW 双向对账 · 未映射表写入默认报错)"]
  end

  subgraph ReadUI["4. 前端实体与字段调和层 (@onewrite/reconciler & @onewrite/react · 与后端零耦合，可单独使用)"]
    WM["WatermarkTracker: 对比已渲染 cachedSeq 单调防回退 (同步 readEnvelope 精确采样 · 冷缓存必返回)"]
    Store["ReconcilerStore: EntityCoordinator 同行多列串行保存队列 + 分离式 listenersMap / 懒激活 machinesMap"]
    FSM["FieldStateMachine (E1~E12): 邻列升版静默快进 baseVersion · IME 跨浏览器保护 · deferredCanonical 防跳光标"]
  end

  UI --> Gate
  Agent --> Gate
  Gate --> Prep --> Ctx --> Exact --> Atomic
  Atomic -->|"COMMIT"| Batch
  Batch --> Ring --> EffCoal
  Batch --> EffImm
  Tx <--> SQLite
  Test -.->|"onBeforeCommit 双向行级核验"| SQLite
  EffCoal ==>|"ChangeStreamPacket JSON"| WM
  Core -.->|"同步 ow.readEnvelope"| WM
  WM --> Store --> FSM
  FSM -.->|"按实体串行 onSave (expectedVersion)"| Callers
```

---

## 二、 五卷架构规范导航

| 卷号与文档链接 | 核心内容摘要 |
| :--- | :--- |
| **[第一卷：痛点定位、单进程边界、CDC 对比与兼容性实证](./01-research-and-positioning.md)** | • $O(N \times M)$ 配套义务漏调痛点与首版“单进程长驻 + 同步 SQLite”聚焦策略（不预埋无真实驱动的异步死代码）。<br>• 计算机科学理论溯源、**与数据库触发器 / CDC / ORM `$extends` 的客观优劣对比**。<br>• 数据库、校验库、UI 框架兼容性实证矩阵与五条“坚决不做”红线。 |
| **[第二卷：写侧受控执行壳与规则引擎详设 (`@onewrite/core`)](./02-core-architecture-and-rule-engine.md)** | • 严格门禁顺序（Schema 校验先于接收强类型入参的 `AccessPolicy`）、匿名 `actor.id: null` 约定、移除 `ctx.tx` 与服务端 `actor.scopeId` 注入。<br>• **4×4 全闭合 `(op, initialKey, key)` 净折叠状态表**（补齐 `delete` 起点与非法转移抛错）与 `ctx.invoke` 嵌套执行规范。<br>• **经 `tsc 6.0.3 --strict` 实测零报错、零 `any` 退化的完整 TypeScript 类型定义**与内联 CAS 黄金示例。 |
| **[第三卷：前端实体/字段调和器与读水位桥详设 (`@onewrite/reconciler` & `@onewrite/react`)](./03-frontend-reconciler-and-sync-bridge.md)** | • 根治大表格同行多字段自冲突：`EntityCoordinator` 同实体单通道串行队列 + E1/E7 邻列升版自动快进与重基（含重基耗尽回退 `error` 语义）。<br>• E1～E12 状态转移表、Chromium vs WebKit/Safari `compositionend` 事件序兼容、`inputProps` 契约。<br>• **《后端接口需满足的分级最小协议（L1～L3）》** 与同步 `readEnvelope` 单调读水位防回退算法。 |
| **[第四卷：依赖基线、纯 ESM 发布、文件结构与双档渐进门禁](./04-project-structure-and-dependencies.md)** | • 现代稳健基线：**Node.js `>= 22.13.0`（无需 CLI flag 使用 `node:sqlite` + 原生 `require(esm)`）、`typescript ^6.0.3`（保障 `typescript-eslint` / `knip` / `attw` 编程 API 稳定运行，可选配 TS 7 `tsgo`）、纯 ESM 发布**。<br>• 首版 5 个核心包的单文件目录树（含编译期类型断言 `types.test-d.ts`）、全量阈值表与 `check:dev` / `check:release` 双档门禁。 |
| **[第五卷：38 项边界场景验收矩阵、触发器对账与分期路线](./05-edge-cases-and-verification-matrix.md)** | • 覆盖类型防 `any` 退化、非法账本转移报错、嵌套 `invoke` 禁 `prepare`、同行多列串行、未映射表写入拦截等 **38 项验收矩阵**。<br>• 基于 `OneWriteObserver.onBeforeCommit` + SQLite `TEMP TRIGGER` `OLD/NEW` 快照的双向对账引擎，以及优先验证 `virtual-grid-board` 的 Stage 0 推进路线。 |
