# 第四卷：依赖基线、纯 ESM 发布、文件结构与双档渐进门禁

本卷规定 `OneWrite` 首版（v1）仓库的工程化基线：**Node.js `>= 22.13.0` 纯 ESM 单格式发布、兼顾 `typescript-eslint` / `knip` 编程 API 兼容性的 `typescript ^6.0.3` 基线、严格收敛的 5 个核心子包、含编译期类型回归测试（`types.test-d.ts`）的单文件目录树，以及匹配研发阶段的双档质量门禁**。

---

## 一、 依赖选型与纯 ESM 发布规范

### 1. 首版（v1）五包生产依赖矩阵（零第三方运行时依赖）

- **Node.js 基线**：`"engines": { "node": ">=22.13.0" }`（Node.js 20 已于 `2026-04-30` 停止维护；Node 22.13+ 与 Node 24 LTS 默认提供稳定的 `require(esm)`，且无需 CLI flag 即可加载内置 `node:sqlite`）。
- **纯 ESM 单格式发布**：仅构建输出 ESM（`./dist/index.js` + `./dist/index.d.ts`，不使用 Top-Level Await），避免同一进程混用 ESM 与 CJS 引发双份模块实例风险；错误识别统一通过 `OneWriteError.is(err)`（`Symbol.for("@onewrite/error")` + 结构化 `err.code`）完成。
- **零外部生产依赖**：所有发布子包 `"dependencies": {}`，并声明 `"sideEffects": false`。

```json
{
  "type": "module",
  "sideEffects": false,
  "files": ["dist"],
  "engines": { "node": ">=22.13.0" },
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  }
}
```

| 子包名 | 所属层与阶段 | 外部运行时依赖 | `peerDependencies` | 职责与体积上限（实测后锁定防退化） |
| :--- | :---: | :---: | :--- | :--- |
| **`@onewrite/core`** | 写侧 · Phase 2 | **无 (`{}`)** | 无 | 同步事务工作单元执行壳、4×4 净折叠双层账本、三阶规则、按租户隔离流、复合幂等与可观测钩子（预算 `< 12 KB min+gzip`，实测 `10.86 KB`） |
| **`@onewrite/sqlite`** | 写侧 · Phase 2 | **无**（仅引 `core`） | 无（纯鸭子接口） | 零依赖兼容 `node:sqlite`、`better-sqlite3`、`bun:sqlite` 与持久化幂等存储 |
| **`@onewrite/testing`** | 写侧 · Phase 2 | **无**（仅引 `core`） | 无 | `FakeClock`、`onBeforeCommit` + `TEMP TRIGGER` 新旧行对账器（结构化 `SqliteAuditorError`）、目录校验器、ESLint 边界规则 |
| **`@onewrite/reconciler`** | 读侧 · Phase 1 | **无 (`{}`)** | 无 | `EntityCoordinator` 同行串行队列、E1～E12 字段状态机、享元池与单调读水位追踪器（预算 `< 6 KB min+gzip`，实测 `5.03 KB`） |
| **`@onewrite/react`** | 读侧 · Phase 1 | **无**（仅引 `reconciler`） | `react: ">=18.0.0"`<br>`@tanstack/react-query: ">=5.0.0"` (optional) | React 18/19 `useSyncExternalStore` 绑定与跨浏览器 IME `inputProps` 封装 |

### 2. 根工作区开发工具链基线（稳健兼容优先）

| 工具包 | 版本选型 | 选型理由与工具链兼容性说明 |
| :--- | :--- | :--- |
| **`pnpm`** (`packageManager`) | `>= 10.0.0` | Monorepo 工作区与 `catalog:` 依赖版本统一管理 |
| **`typescript`** | `^6.0.3` | **关键兼容决策**：TypeScript 7（Go 原生版 `tsgo`）移除了传统 JS 编程编译器 API（`ts.createProgram`），直接升至 `7.x` 会导致依赖该 API 的 `typescript-eslint`、`knip`、`attw` 与类型测试挂死。因此在根开发依赖中使用 **`typescript ^6.0.3`** 保障全套静态分析链路 100% 稳定运行（5 个核心包编译仅需 `< 1s`），可按需将 `@typescript/native` 作为可选 CLI 辅助验证 |
| **`tsdown`** | `^0.23.12` | 基于 Rolldown / Oxc 输出纯 ESM 产物与 `.d.ts`（配合子包 `tsconfig.lib.json` 的 `isolatedDeclarations: true`） |
| **`vitest`** + **`@vitest/coverage-v8`** | `^5.1.2` | 根 `vitest.config.ts` (`test.projects`) 统一承载单测、`--typecheck` 类型断言测试、覆盖率与 `vitest bench` |
| **`fast-check`** | `^5.0.1` | 属性随机序列测试（覆盖合法/非法账本折叠序列、同行多列编辑与乱序回包） |
| **`eslint`** + **`typescript-eslint`** | `^9.39.4` / `^8.77.0` | 有意固定在成熟的 **ESLint 9.x Flat Config** 线，确保与下方 `boundaries` 及 `import-x` 插件生态稳定兼容 |
| **`eslint-plugin-boundaries`** + **`eslint-plugin-import-x`** + **`eslint-import-resolver-typescript`** | `^7.4.5` / `^4.20.4` / `^4.4.6` | `boundaries` 锁死 `L0 -> L3` 单向分层；`import-x/no-cycle` 拦截同层文件循环引用 |
| **`knip`** | `^6.58.0` | 封版阶段 `--strict` 扫描孤立文件、未引用导出、未声明依赖与死类型 |
| **`@arethetypeswrong/cli`** + **`publint`** | `^0.18.6` / `^0.3.25` | 校验纯 ESM `exports` 与 `.d.ts` 类型解析合规性 |
| **`size-limit`** + **`@size-limit/preset-small-lib`** | `^14.3.0` | 锁定实测包体积防退化基线（`core <= 12 KB`、`reconciler <= 6 KB`） |
| **`@changesets/cli`** | `^3.2.0` | 多包版本管理、变更日志与 `--provenance` 发布 |

---

## 二、 文件组织结构（精确到每个源码文件）

### 1. 目录组织四项原则
1. **做一期、建一期**：仓库内仅按当前实施阶段创建对应子包目录，绝不预先建空包或未经真实驱动测试的预留代码。
2. **禁止杂物桶与多层中转**：不创建 `utils.ts / helpers.ts / common.ts`；每个子包 `src/` 仅保留唯一顶层 `src/index.ts` 出口。
3. **纯标准原语与配置常量单点收拢**：`core` 与 `reconciler` 不导入任何 `node:*` 内置模块；时钟/定时器/UUID 统一经 `src/env.ts` 访问 `globalThis` 标准原语，可调阈值统一定义于 `src/config.ts`。
4. **包内 `L0 -> L1 -> L2 -> L3` 单向无环分层**。

### 2. 首版仓库完整目录树

```text
oneWrite/
├── .github/workflows/ci.yml               # Node 22 LTS / Node 24 LTS / Bun 矩阵执行测试与发布门禁
├── .changeset/config.json
├── docs/                                  # 五卷架构与工程规范文档
├── .gitignore
├── .npmrc                                 # strict-peer-dependencies=true, prefer-workspace-packages=true
├── LICENSE
├── README.md
├── package.json                           # scripts: build, typecheck, test, check:dev, check:release
├── pnpm-workspace.yaml
├── tsconfig.base.json                     # 全仓严格 TS 6 基线
├── tsconfig.lib.json                      # extends base, isolatedDeclarations: true (专供子包 src/)
├── tsdown.shared.ts                       # 共享纯 ESM + dts 构建配置
├── eslint.config.mjs
├── knip.json
├── vitest.shared.ts
├── vitest.config.ts
│
├── packages/
│   ├── reconciler/                        # [@onewrite/reconciler] 零后端依赖前端实体协调与草稿状态机内核
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── tsconfig.test.json
│   │   ├── tsdown.config.ts
│   │   ├── src/
│   │   │   ├── types.ts                   # [L0] 状态向量、ReconcilerCodedError 与 JSON 线协议类型
│   │   │   ├── env.ts                     # [L0] 前端时钟与定时器注入层
│   │   │   ├── config.ts                  # [L0] 防抖、重试、maxConflictRebases 等默认阈值
│   │   │   ├── field-machine.ts           # [L1] E1~E12 纯函数状态机（邻列版本快进、重基与上限回退、deferredCanonical）
│   │   │   ├── entity-coordinator.ts      # [L1] 同 entityKey 多字段串行保存队列与共享行版本推进器
│   │   │   ├── watermark.ts               # [L1] 基于已渲染 cachedSeq 的单调防回退读水位追踪器
│   │   │   ├── store.ts                   # [L2] 分离式 listenersMap + machinesMap + 引用缓存 getSummary
│   │   │   └── index.ts                   # [L3] 公开导出
│   │   └── test/
│   │       ├── field-machine.prop.test.ts
│   │       ├── multi-field-row.prop.test.ts
│   │       └── watermark.test.ts
│   │
│   ├── react/                             # [@onewrite/react] React 18/19 视图绑定层
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── tsconfig.test.json
│   │   ├── tsdown.config.ts
│   │   ├── src/
│   │   │   ├── context.ts                 # [L0] OneWriteProvider
│   │   │   ├── use-synced-field.ts        # [L1] inputProps (Chromium/WebKit IME 兼容) + Render 纯投影
│   │   │   ├── use-stream-invalidation.ts # [L1] 查询缓存按资源键失效与慢读防回退包装器
│   │   │   ├── use-reconciler-summary.ts  # [L1] 顶栏状态计数订阅 Hook
│   │   │   ├── use-unsaved-guard.ts       # [L1] 视口外未决条目汇总与路由离开守卫
│   │   │   └── index.ts                   # [L2] 公开导出
│   │   └── test/
│   │       └── react-reconciler.test.tsx
│   │
│   ├── core/                              # [@onewrite/core] 同步事务写操作受控执行壳内核
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── tsconfig.test.json
│   │   ├── tsdown.config.ts
│   │   ├── src/
│   │   │   ├── types.ts                   # [L0] 全量公共接口、StandardSchemaV1、SyncDriver/Idempotency/Observer SPI
│   │   │   ├── errors.ts                  # [L0] ErrorCode 18 项联合类型与带 Symbol 标记的 OneWriteError
│   │   │   ├── env.ts                     # [L0] Web Standard 时钟 / 定时器 / randomUUID 注入层
│   │   │   ├── config.ts                  # [L0] CoreLimitsConfig 默认阈值与启动校验器
│   │   │   ├── codec.ts                   # [L1] Tagged JSON 编解码（支持 BigInt / Date / Uint8Array）
│   │   │   ├── hash.ts                    # [L1] 原始入参流式确定性哈希（Schema 校验前计算）
│   │   │   ├── tarjan.ts                  # [L1] Tarjan 查环 + 按 rule.id 字典序打破平局的 Kahn 全序拓扑排序
│   │   │   ├── ring-buffer.ts             # [L1] 2 的幂定长环形缓冲区
│   │   │   ├── coalescer.ts               # [L1] 首包直发 + 冷却窗口合流器与 flushAll
│   │   │   ├── singleflight.ts            # [L1] 租户复合键在途请求合并表
│   │   │   ├── resource.ts                # [L1] defineResource 与父级/级联图展开
│   │   │   ├── journal.ts                 # [L1] 4x4 闭合 (op, initialKey, key) 净折叠账本与压缩批次投影器
│   │   │   ├── mutator.ts                 # [L2] trackMutator 记账包装器与 derive 白名单受限账本代理
│   │   │   ├── rules.ts                   # [L2] Fail-Closed AccessPolicy、四阶段 AtomicRule 与隔离重试 EffectRule
│   │   │   ├── action.ts                  # [L2] defineAction 重载工厂（静态标记 THasPrepare）与 PrepareContext
│   │   │   ├── onewrite.ts                # [L3] createOneWrite 管线、同步 invoke、onBeforeCommit、同步 readEnvelope 与 drain
│   │   │   └── index.ts                   # [L3] 严格导出 8 个运行时符号与公共类型
│   │   └── test/
│   │       ├── types.test-d.ts            # 编译期类型锁：断言 tx/actor 绝不退化为 any、禁 ctx.tx、禁 invoke 带 prepare 动作
│   │       ├── tarjan.test.ts
│   │       ├── codec-hash.prop.test.ts
│   │       ├── journal-move.prop.test.ts  # 覆盖 4x4 合法序列与非法转移抛 INVALID_FACT_TRANSITION
│   │       ├── rules-and-access.test.ts
│   │       ├── idempotency.prop.test.ts
│   │       ├── onewrite.test.ts
│   │       └── overhead.bench.ts
│   │
│   ├── sqlite/                            # [@onewrite/sqlite] 本地同步 SQLite 驱动
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── tsconfig.test.json
│   │   ├── tsdown.config.ts
│   │   ├── src/
│   │   │   ├── types.ts                   # [L0] SyncSqlDatabase 鸭子接口
│   │   │   ├── config.ts                  # [L0] SqliteDriverConfig（表名正则、busyTimeoutMs、清理批大小、WAL）
│   │   │   ├── idempotency-store.ts       # [L1] 唯一冲突返回 { inserted: false } + rowid IN (... LIMIT ?) 清理
│   │   │   ├── driver.ts                  # [L2] BEGIN IMMEDIATE / SAVEPOINT、actor 透传与同步锁防 Promise 校验
│   │   │   └── index.ts                   # [L3] createSqliteDriver, createSqliteIdempotencyStore
│   │   └── test/
│   │       └── sqlite-driver.test.ts      # 基于 Node 22/24 内置 node:sqlite 实跑与 bun:sqlite 差异模拟
│   │
│   └── testing/                           # [@onewrite/testing] 触发器物理对账与目录契约校验套件
│       ├── package.json
│       ├── tsconfig.json
│       ├── tsconfig.test.json
│       ├── tsdown.config.ts
│       ├── src/
│       │   ├── fake-clock.ts              # [L1] 确定性虚拟时钟与定时器推进器
│       │   ├── sqlite-auditor.ts          # [L2] 挂载 observer.onBeforeCommit + TEMP TRIGGER 双向对账（未映射表默认报错）
│       │   ├── catalog-verifier.ts        # [L2] 扫描 Action 目录强制校验 access 策略声明、回滚零泄漏与幂等隔离
│       │   ├── eslint-boundary-rule.ts    # [L2] 限制业务代码绕过 mutators 直调裸数据库连接
│       │   └── index.ts                   # [L3] createFakeClock, attachSqliteAuditor, verifyActionCatalog, createOneWriteBoundaryRule
│       └── test/
│           └── auditor.test.ts
│
└── examples/
    ├── virtual-grid-board/                # [Stage 0 / 前端可独立运行 Vite 样板] 5,000 单元格享元挂载 + 同行多列连续编辑 + AI 改邻列 + 中文拼音输入
    └── desktop-doc-workspace/             # [写侧样板] 桌面工作台多角色跨目录移动文档、自动审计、缓存清理与触发器对账
```

---

## 三、 集中配置阈值清单（`src/config.ts`，无未消费预留项）

| 所属包 | 配置项 | 默认值 | 用途与校验规则 |
| :--- | :--- | :--- | :--- |
| `core` | `limits.maxExactFactsPerTx` | `10_000` | 单事务内精确真相账本最大独立实体数 |
| `core` | `limits.defaultCoalesceThreshold` | `64` | 提交后单父作用域明细折叠为 `WILDCARD` 的上限 |
| `core` | `limits.maxCascadeDepth` | `4` | `derive` 阶段最大链式传播轮数（`1..16`） |
| `core` | `limits.ringBufferCapacity` | `512` | 单进程内存变更流环形缓冲区槽位数（2 的幂） |
| `core` | `limits.defaultCoalesceWindowMs` | `16` | `coalesced` 规则默认冷却合并窗口（毫秒） |
| `core` | `limits.slowAtomicPhaseWarnMs` | `50` | 事务锁内耗时触发 `observer.onSlowAtomicPhase` 的阈值（毫秒） |
| `core` | `limits.defaultDrainTimeoutMs` | `5_000` | `drain()` 默认等待超时（毫秒） |
| `core` | `limits.defaultPrepareTimeoutMs` | `30_000` | 锁外 `prepare` 默认超时（毫秒，联动 `prepCtx.signal`） |
| `core` | `limits.defaultIdempotencyTtlMs` | `86_400_000` | 持久化幂等记录默认保留时长（24 小时） |
| `core` | `limits.defaultEffectMaxRetries` | `2` | `EffectRule` 瞬态错误默认重试次数 |
| `core` | `limits.defaultEffectRetryBaseMs` | `50` | `EffectRule` 指数退避基础间隔（毫秒） |
| `sqlite` | `tableName` | `"_onewrite_idempotency"` | 幂等表名（经 `/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/` 校验） |
| `sqlite` | `expiredCleanupBatchSize` | `32` | 写提交末尾 `WHERE rowid IN (SELECT ... LIMIT ?)` 定量清理上限 |
| `sqlite` | `savepointPrefix` | `"ow_sp_"` | 嵌套 `SAVEPOINT` 名称前缀 |
| `sqlite` | `busyTimeoutMs` | `5_000` | 连接初始化 `PRAGMA busy_timeout` 毫秒数 |
| `sqlite` | `enforceWalMode` | `true` | 非内存库初始化核验 `PRAGMA journal_mode = WAL` |
| `reconciler` | `defaultDebounceMs` | `800` | 字段自动保存默认防抖间隔（毫秒） |
| `reconciler` | `defaultMaxWaitMs` | `undefined` | 持续输入时可选最大等待保存间隔 |
| `reconciler` | `defaultMaxConflictRebases` | `3` | 同行邻列升版引发冲突但本列旧值未变时的自动重基上限（超限落入 `error`） |
| `reconciler` | `defaultMaxRetries` | `3` | 可恢复瞬态网络错误默认自动重试次数 |
| `reconciler` | `defaultRetryBaseMs` | `500` | 前端退避重试起始间隔（毫秒） |
| `reconciler` | `defaultRetryMaxMs` | `8_000` | 前端退避重试最大单次间隔（毫秒） |
| `reconciler` | `defaultConflictStrategy` | `"keep-local-and-flag"` | 同列真冲突默认处理策略 |

---

## 四、 双档渐进质量门禁

1. **日常开发迭代档（`pnpm check:dev` —— Stage 0 与日常重构期每轮必跑）**：
   - 先执行 `pnpm run build` 生成最新 `dist`（保障 `#38` 双入口加载验证在全新克隆仓库同样真实生效）；
   - **`tsc --noEmit` + `vitest typecheck`（执行 `types.test-d.ts`，确保类型推断零 `any` 退化）**；
   - `eslint` 核心架构边界：拦截跨层逆向引用（`boundaries`）、循环依赖（`import-x/no-cycle`）及 `core / reconciler` 误引 `node:*` 模块；
   - `vitest run` 运行单测、属性测试与 SQLite `TEMP TRIGGER` 对账测试。
2. **封版与主干准入档（`pnpm check:release` —— API 稳定后 CI 强制卡点）**：
   - 包含 `check:dev` 全部检查；
   - `knip --strict` 清零未引用文件、多余导出与死类型；
   - `eslint --max-warnings=0` 开启环境原语与业务配置常量隔离检查；
   - 覆盖率卡点：核心状态机与账本模块 `lines >= 95%, branches >= 90%`；
   - `tsdown` 纯 ESM 构建 + `publint` + `attw --pack` + `size-limit` 包体积回归校验。
