# 第五卷：38 项边界场景验收矩阵、触发器对账与分期路线

本卷作为首版（v1）编码与测试验收的量化清单，锁定前后端 38 个高危并发与类型/语义边界场景、基于 `OneWriteObserver.onBeforeCommit` 与 `TEMP TRIGGER` 的物理对账规范，以及优先验证前端调和亮点的务实交付路线图。

---

## 一、 38 项核心边界场景与自动化测试验收矩阵

### A. 类型防退化、鉴权安全与 4×4 闭合净折叠账本（11 项）

| # | 边界故障场景 | 确定性防护机制 | 自动化测试验收条件 |
| :--- | :--- | :--- | :--- |
| **01** | **`createOneWrite` 因 `TEnv["rawTx"]` 索引访问导致泛型反推失败，使 `tx / actor / mutators` 静默退化为 `any` 或 `unknown`** | `createOneWrite` 直接以 `driver: SyncUnitOfWorkDriver<TMutators, TRawTx, TActor>` 为正向推断源，其余槽位加 `NoInfer`；独立规则采用柯里化 `defineAtomicRule<AppEnv>()(spec)` | `types.test-d.ts`（纳入 `check:dev`）：静态断言 `IsAny<typeof tx> === false`、`typeof meta.actor.scopeId === "string"`，调用不存在方法触发 `@ts-expect-error` |
| **02** | 门禁若先跑鉴权函数再跑 Schema 校验，`AccessPolicy` 函数将收到未经校验的裸输入；且无法区分匿名访客与已登录用户 | 严格执行 `运行态检查 -> Schema 校验 -> AccessPolicy & Guard -> 幂等快查`；未登录约定 `actor.id === null`，`"authenticated"` 与 `{ roles }` 强制校验 `actor.id !== null` | 传入非法格式入参断言先报 `VALIDATION_ERROR`；传入 `{ id: null, role: "member" }` 访问 `"authenticated"` 或 `{ roles: ["member"] }` 断言均抛 `FORBIDDEN` |
| **03** | Action 漏配权限策略默认放行（Fail-Open），或客户端伪造 `tenantId` / 错误 `fromFolderId` 绕过旧目录缓存清理 | `ActionSpec.access` 为必填项（`verifyActionCatalog` 扫描漏配判败）；`createMutators` 绑定服务端 `actor.scopeId`；`move` 在事务锁内 `SELECT` 真实旧目录并在 `UPDATE` 带 `AND version = ?` | 恶意传入越权参数移动文档，断言仅当前 `actor.scopeId` 下数据可改，且真实旧目录缓存与审计被准确更新 |
| **04** | `Action.run` 绕过仓储写裸 SQL，或业务直接写入一张未注册到对账映射表中的新表导致对账器漏检 | `ActionContext` 不暴露 `tx`；**`attachSqliteAuditor` 对未在 `tables` 映射也未列入 `ignoreTables` 白名单的任何表写入默认抛 `UNMAPPED_TABLE_WRITE`** | 编译期断言 `ctx.tx` 报错；在事务内写入未映射表 `secret_table`，断言 `onBeforeCommit` 对账器立即抛错并回滚事务 |
| **05** | **同事务内 `delete` 后同主键再 `create`（`REPLACE` / Upsert），或 `mutator` 误记出 `delete -> update`、`create -> create` 等非法序列** | **4×4 全闭合 `(op, initialKey, key)` 转移矩阵**：`delete(K0) + create(K1)` 折叠为 `update(K0 -> K1)`；其余 5 种非法组合（`create/update + create`、`delete + update/move/delete`）立即抛 `INVALID_FACT_TRANSITION` | `fast-check` 同时生成合法序列（核对 `create+move`、`move(A->B->C)`、`move+delete`、`delete+create` 与始末快照一致）与非法序列（断言 100% 抛 `INVALID_FACT_TRANSITION`） |
| **06** | 同表多字段分步派生（`Order.subtotal -> Order.total`）与真环路区分、同层多规则执行顺序不一致，或 `derive` 链超过 `maxCascadeDepth` 静默截断 | 基于 `(resource, aspect) + after` 跑 Tarjan 查环保证终止性，再用按 `rule.id` 字典序破平局的 Kahn 算法生成唯一确定性全序；级联达到 `maxCascadeDepth` 仍有待触发 `derive` 规则时抛 `CASCADE_DEPTH_EXCEEDED` 回滚 | 真环启动即抛 `CYCLE_DETECTED`；打乱注册顺序初始化两次实例断言同层触发顺序完全一致；超深度链断言抛 `CASCADE_DEPTH_EXCEEDED` 且零脏数据落盘 |
| **07** | `derive` 规则通过 `ctx.mutators` 修改未在 `emits` 中声明的资源绕过静态防环 | `derive` 上下文的 `ctx.mutators` 绑定白名单账本代理，越界记账立即抛 `UNDECLARED_DERIVE_EMIT` 回滚 | 在 `derive` 内调用未声明资源的 mutator，断言抛 `UNDECLARED_DERIVE_EMIT` 且事务回滚 |
| **08** | `mutator` 内联升版与 `phase: "version"` 重复叠加导致版本跳 2 | 明确模式 A（主编辑行内联 CAS）与模式 B（聚合父资源事务末由 `phase: "version"` 合并升版 1 次并调 `recordVersion`）二选一 | 单事务改 10 个子任务，断言父项目 `phase: "version"` 仅跑 1 次 `UPDATE` 且 `Receipt.entityVersions` 含最新父版本号 |
| **09** | 单事务更新 200 行（超 64 行折叠线）导致 `audit / outbox` 丢主键，或 `detail` 驻留 `RingBuffer` 泄露内存 | 双层账本隔离：`AtomicRule` 读全量 `ExactFactView`；提交后 `CommittedChangeBatch` 剥离 `detail` 并将超阈值作用域折叠为 `WILDCARD` | 更新 200 行带 `detail` 记录，断言 `audit` 表落盘 200 个主键，而 `RingBuffer` 批次不含 `detail` 且折叠为单条 `WILDCARD` |
| **10** | 单事务意外写入数万行撑爆内存，或全局误判导致已声明 `allowBulkSummary` 的资源无法降级摘要 | **按资源粒度**核验：仅当该资源不存在 `allowBulkSummary !== true` 的监听 `AtomicRule` 时允许超限降级摘要，否则新增独立实体键超 `maxExactFactsPerTx`（`10,000`）当刻抛 `EXACT_LEDGER_OVERFLOW` 中止 | 同一实例同时注册可摘要资源与精确审计资源：前者超限平稳降级摘要，后者在第 51 次记账瞬间抛 `EXACT_LEDGER_OVERFLOW` 回滚 |
| **11** | 对外异步 `await redis.del()` 与同步 SQLite 锁边界冲突 | 对外 `ow.actions.*` 统一返回 `Promise<MutationReceipt>`；同步事务锁内检测到任何 Thenable 返回立即抛 `SYNC_TX_ASYNC_FORBIDDEN` 回滚 | 同步 SQLite 配异步 `redis.del` 正常运行；锁内规则误返 Promise 立即抛 `SYNC_TX_ASYNC_FORBIDDEN` |

### B. 嵌套 `invoke`、并发幂等、触发器提交前钩子与 SQLite 分叉（10 项）

| # | 边界故障场景 | 确定性防护机制 | 自动化测试验收条件 |
| :--- | :--- | :--- | :--- |
| **12** | **在同步事务内 `ctx.invoke` 一个声明了异步 `prepare` 的子 Action，或保存点回滚残留 `derive` 信号，或 `onRollback` 补偿抛错吞掉原始业务错误** | `ctx.invoke` **编译期静态拒绝 `THasPrepare = true` 的子动作**（运行时抛 `NESTED_PREPARE_FORBIDDEN`）；采用 `O(1)` 写时复制 Undo-Log 保存点栈回滚条目与 `derive` 触发增量；`onRollback` 同步/异步异常独立捕获上报 `onRollbackError` 并始终重抛原始业务错误 | `types.test-d.ts` 验证 `ctx.invoke(actionWithPrepare)` 编译报错；子保存点回滚后断言 `derive` 触发 `0` 次；补偿函数抛错时后续补偿仍执行且调用方拿到原始 `OneWriteError` |
| **13** | 对账器缺少提交前切入点导致无法在 `COMMIT` 前拦住漏记事务 | `OneWriteObserver.onBeforeCommit(tx, exactFacts)` 在 `AtomicRule` 与幂等落盘完成后、`COMMIT` 前同步触发，抛错即连带回滚整笔事务 | 故意漏记 1 行写入，断言 `onBeforeCommit` 抛出对账差异异常且数据库物理回滚零落盘 |
| **14** | Schema 含动态默认值导致重试哈希变化；或跨进程同 `operationKey` 并发 `saveInTx` 撞唯一约束 | `payloadHash` 对校验前的 `rawInput` 计算；`saveInTx` 遇唯一冲突返回 `{ inserted: false }`，自动回滚重复事务并 `find()` 重读赢家回执返回 `idempotentReplay: true` | 模拟动态默认字段 Schema 与 `saveInTx` 唯一冲突，断言并发输家平滑回滚并返回赢家的幂等回执 |
| **15** | `immediate` 规则配 `onFailure: "throw"` 时漏传 `operationKey` 引发重试双写，或返回 `BigInt` 时幂等序列化崩溃 | 未传 Key 时退化为 `effectWarnings`（或由 `requireOperationKey: true` 门禁拦截）；传 Key 失败保留 `effects_done = 0` 抛带 `{ committed: true }` 的 `EFFECT_EXECUTION_FAILED`，重试经 `codec.ts` 无损还原 `BigInt` 与结构化 `TKey` 补删缓存 | 首次删缓存抛错断言库已落盘且抛 `EFFECT_EXECUTION_FAILED`；同 Key 重试断言写库 `0` 次、缓存补删成功且原样返回 `BigInt` 回执 |
| **16** | 后台异步 `coalesced` 规则耗尽重试或 `ow.subscribe` 监听器同步/异步抛错引发 `UnhandledPromiseRejection` 崩溃进程 | 规则与每个流监听器均运行在独立同步/异步故障舱，错误分别上报 `onEffectError` / `onSubscriberError`，绝不阻断后续监听器或 `drain()` | 令 `coalesced` 规则与首个 `subscribe` 监听器持续抛错/reject，挂载 `process.on("unhandledRejection")` 断言计数为 `0` 且后续监听器正常收包 |
| **17** | 锁外异步 `prepare` 期间目标行被并发修改（TOCTOU），或外部接口挂死锁死 `Singleflight` | `prepCtx.pin(Res, key, ver)` 进锁首步调 `readVersion` 核验；超时触发 `prepCtx.signal` 中止并释放单飞槽位 | `prepare` 挂起期改库断言抛 `REVISION_CONFLICT`；推进超时断言抛 `PREPARE_TIMEOUT` 且后续重试畅通 |
| **18** | 原地移动或 `changes === 0` 触发空升 `seq`；`migration` 模式误发外部通知 | `record` 返回 `null` 视作 No-op 跳过规则与 `seq` 递增；`skipInModes` 在迁移/测试模式下静默外部规则 | 原地移动断言 `seq` 不变；`migration` 模式写入断言外部规则触发 `0` 次 |
| **19** | 停机 `drain()` 丢失 `16ms` 冷却窗尾包，或冷却期内客户端补拉 `RingBuffer` 出现空洞 | `COMMIT` 同步瞬间直写 `RingBuffer`；`drain()` 强制执行 `coalescer.flushAll()` | `COMMIT` 后 `0ms` 调 `getChangesSince` 立即可得最新批次；调 `drain()` 即刻刷出待发合流包 |
| **20** | `node:sqlite` 裸写 `DELETE ... LIMIT ?` 语法报错、`bun:sqlite` `.get()` 未命中返 `null` 及 `undefined` 参数报错 | 过期清理统一用 `WHERE rowid IN (SELECT rowid ... WHERE expires_at <= ? LIMIT ?)`，判空统一 `row == null`，空参统一 `val ?? null` 并配 `PRAGMA busy_timeout` | 在 Node 22/24 `node:sqlite` 与 `bun:sqlite` 模拟驱动下全套用例与定量 TTL 清理通过 |
| **21** | 进程重启后内存 `seq` 归 1 导致客户端 `lastSeq=50` 丢弃新推送；或多租户环境下变更流跨租户串流泄露主键 | 启动生成随机 `epoch`，客户端见 `epoch` 变化立即全量重拉；`ChangeStreamPacket` 携带 `scopeId`，按 `scopeId` 独立冷却合流并支持 `subscribe` / `getChangesSince` 传入 `{ scopeId }` 过滤 | 重建新 `epoch` 断言触发重同步；租户 A/B 交替写入断言各自订阅与补拉仅收到本租户数据包 |

### C. 前端同行多列协调、分级协议退化、IME 与单调读水位（17 项）

| # | 边界故障场景 | 确定性防护机制 | 自动化测试验收条件 |
| :--- | :--- | :--- | :--- |
| **22** | **同一行（共享行级 `version`）连续编辑 `title` 和 `note` 两列，并发发出相同 `expectedVersion=5` 导致自冲突** | `EntityCoordinator` 按 `entityKey` 单通道串行调度：`title (v5)` 返回 `newVersion=6` 后自动推进同行共享版本再发出 `note (v6)` | 同行连续修改 3 个不同字段推进防抖，断言请求严格按 `v5 -> v6 -> v7` 串行成功，零冲突 |
| **23** | **编辑 `note`（脏态未发）期间后台改了同行 `priority` 推来快照 `v6`（`note` 值未变），若不推进版本后续必冲突** | E1 脏态见 `rVer > baseVersion && isEqual(rVal, baseValue)` 静默快进 `baseVersion = 6`，保留本地草稿 | 脏态喂入本列值未变的 `v6` 快照后触发保存，断言携带 `expectedVersion: 6` 一次成功 |
| **24** | **`note (v5)` 在途期间恰好撞上他人改同行 `priority (v6)` 返回结构化冲突；或极端高频争用连续重基超上限；或传统后端仅返裸 `409` 无 `remoteValue`** | E7 见 `isEqual(remoteVal, sentBaseValue)` 在 `maxConflictRebases (3)` 内自动重基重发；**超 `3` 次上限或传统 `409` 缺失 `remoteValue` 时安全落入 `error` 态并唤醒队列下一列（绝不崩溃或伪造同值 `conflict`）** | 分别验证：① 1 次异列撞车透明重发成功；② 连续 4 次异列撞车转入 `error` 态不死循环；③ 裸 `409` 无 `remoteValue` 安全转入 `error` 态 |
| **25** | 他人真正修改了**同一列 `note`** 为不同文本引发同列真冲突 | E1/E7 识别 `!isEqual(remoteVal, baseValue) && !isEqual(remoteVal, localValue)` 进入 `conflict` 态，闭环 `acceptRemote / forceOverwrite / resolveConflict` | 触发同列异值冲突，验证三种解决动作均能解除锁定并恢复后续自动保存 |
| **26** | 打字或中文拼音合成期间后台刷新吞字 | `isDirty` 或 `isComposing` 期间拒绝远端快照覆盖 `localValue`；干净字段 Render 纯投影零闪烁更新 | 拼音合成与脏草稿期连续注入 10 次远端刷新，断言草稿零丢失、同页干净字段即时更新 |
| **27** | Chromium (`input -> compositionend`) 与 WebKit/Safari (`compositionend -> input`) 拼音事件序相反 | `inputProps` 统一读 `e.currentTarget.value` 完整文本，双内核事件序收敛一致 | 按两种事件序模拟在已有文字后追加中文选词，断言最终保存文本与发送次数一致 |
| **28** | 聚焦期（`isFocused=true`）服务端 `trim()` 改写导致光标跳至末尾或卡死脏态重复提交 | 置 `deferredCanonical = true`（`isDirty === false`，`flush()` 为空操作），待 `E12. blur()` 失焦对齐显示值 | `fast-check` 交织聚焦输入尾空格、服务端 trim、手动 `flush()` 与 `blur()`，断言不跳光标、顶栏脏计数归零、失焦对齐 |
| **29** | 在途期先收 WebSocket `v3` 后收慢轮询 `v2`，以及广播早于 RPC 回执到达 | `pendingRemote` 仅在 `rVer >= pendingRemote.version` 单调更新；E6 结算精准认领同版本回显 | 在途期喂入 `v3 -> v2` 及先广播后回执，断言零假冲突且基准停在 `v3` |
| **30** | 403/400/409（含无 `code` 仅带 HTTP `status / statusCode`）确定性错误被盲目重试，或 503 退避等待中途用户继续敲新字引发双定时器撞车 | E7 默认 `isRetryableError` 同时排除确定性 `code` 与 HTTP `400..499`（`408/429` 除外）；E2/E3 新输入强制取消挂起的退避计时器 | 带 `code` 或仅带 `status: 403 / 409` 均断言 `0` 重试；503 退避期打字断言旧重试取消且仅按新防抖发最新值 |
| **31** | 挂载 5,000 个干净单元格内存膨胀或 `getSnapshot` 现拼对象导致 React 撕裂死循环 | 分离 `listenersMap` 与懒创建 `machinesMap`（干净态 `0` 实例，返静态 `null`） | `<StrictMode>` 挂载 5,000 干净格断言 `machinesMap.size === 0` 且零额外重渲染 |
| **32** | 顶栏摘要（`useReconcilerSummary`）在连续打字时逐键重绘 | `getSummary(prefix)` 缓存引用，500 字输入并保存落定全周期仅发生 **3 次**状态跃迁重绘 | `<StrictMode>` 连续输入 500 字符并完成保存，断言顶栏渲染次数 = 初次挂载 + `3` 次 |
| **33** | 虚拟列表滚出视口卸载报错/脏单元格丢状态，或切路由残留幽灵未保存提示 | 非干净实例无监听后台保活；路由离开调 `listPendingEntries(prefix)` 与 `clearScope(prefix)` | 报错后卸载组件断言仍可查得未决项；调 `clearScope` 后清零 |
| **34** | 首屏冷缓存首次查询时撞上后台写入，若丢弃结果返 `undefined` 打崩 TanStack Query v5 | `cachedEntry === undefined` 时无条件采纳并返回 `envelope.data`，仅触发后台静默重查 | 冷启动返回旧 `seq=10`（最新已 `11`），断言正常返回 `seq=10` 数据、`isError === false` 并后台更新至 `11` |
| **35** | 热点资源每秒写入 20 次导致慢读一直小于最新失效点而被无限丢弃饿死 | 热缓存仅对比**已渲染水位 `cachedEntry.seq`**：`envelope.seq >= cachedEntry.seq` 即单调推进，仅丢弃 `< cachedEntry.seq` 的回退包 | 持续推进失效水位并依次返回 `seq = 11, 13, 12`，断言界面推进 `11 -> 13` 且静默丢弃乱序 `12` |
| **36** | 误向 `ow.readEnvelope` 传入异步函数破坏单线程采样原子性 | `ow.readEnvelope` 在类型层（`PromiseLike -> never`）与运行时双重拒绝异步 `readFn` | `types.test-d.ts` 验证 `ow.readEnvelope(async () => ...)` 编译报错，运行时强传亦抛错 |
| **37** | 集成测试依赖脆弱的 `sleep()` 等待刷新完成 | `WatermarkTracker` 提供 `await waitForSeq(receipt.seq)` 确定性水位等待原语 | 写入后 `await waitForSeq(receipt.seq)`，断言返回当刻缓存失效回调已执行 |
| **38** | 纯 ESM 产物在 Node 22/24 CommonJS 宿主中被 `require()` 同步加载兼容性 | 无 Top-Level Await，CI 跑 `publint`、`attw` 及 Node 22/24 真实 CJS `require()` 脚本验证 | ESM `import` 与 CJS `require()` 双入口加载运行一致 |

---

## 二、 基于 `onBeforeCommit` 与 `TEMP TRIGGER` 的物理对账规范（`@onewrite/testing`）

`attachSqliteAuditor(db, { tables, ignoreTables })` 通过以下机制实现无死角核验：

1. **挂载标准 `onBeforeCommit` 钩子**：自动生成 `OneWriteObserver.onBeforeCommit(tx, exactFacts)` 钩子，在四阶段 `AtomicRule` 及幂等表落盘完成后、物理 `COMMIT` 之前同步执行对账；一旦发现偏差直接抛错，使违规事务本身一并回滚。
2. **连接开关与 FTS5 影子表排除**：自动开启 `PRAGMA foreign_keys = ON` 与 `PRAGMA recursive_triggers = ON`；预扫 `CREATE VIRTUAL TABLE <vtab>`，自动跳过 `sqlite_%`、`_onewrite_%`、`<vtab>` 及 `<vtab>_%` 虚拟表内部物理影子表。
3. **未映射业务表与动态 DDL 检测（结构化 `SqliteAuditorError`）**：数据库中所有其余业务表**全部注入 `AFTER INSERT / UPDATE / DELETE` 临时触发器**，所有对账失败统一抛出携带 `auditorCode: SqliteAuditorErrorCode`（`UNMAPPED_TABLE_WRITE`、`AUDITOR_UNTRACKED_WRITE`、`AUDITOR_PHANTOM_FACT`、`AUDITOR_OP_MISMATCH`、`AUDITOR_PARENT_FK_MISMATCH`、`AUDITOR_DDL_AFTER_ATTACH`）的 `SqliteAuditorError`。若挂载后运行了动态建表迁移，可调用 `auditor.refreshTriggers()` 补装触发器；未补装即提交时自动拦截报警。
4. **`OLD / NEW` 双端快照核验**：复合主键按 `pk ASC` 采用 `JSON.stringify([col1, col2])` 编码；对配置了父外键列（如 `folder_id`）的表，触发器同时记录事务前首个 `OLD.folder_id` 与事务末最终 `NEW.folder_id`，与 `ExactFactView` 的 `(op, initialKey, key)` 做双向集合精确比对。

---

## 三、 务实推进路线图（前端亮点先行验证）

| 阶段 | 核心交付与目标 | 准出标准 |
| :--- | :--- | :--- |
| **Stage 0：前端交互亮点原型先行** | 优先实现 `@onewrite/reconciler` + `@onewrite/react` 核心状态机与可独立运行的 Vite 交互应用 `examples/virtual-grid-board`（`pnpm --filter @onewrite-examples/virtual-grid-board dev`：5,000 格享元挂载 + 同行多列连续编辑 + 后台改邻列 + 中文拼音输入），同时建立 `types.test-d.ts` 编译期类型锁 | 在真实浏览器交互下验证零自冲突、零吞字与零光标乱跳，冻结第三卷与第二卷类型签名 |
| **Phase 1：读侧两包正式封版** | 完整打磨 `@onewrite/reconciler` 与 `@onewrite/react`（覆盖表 C 全部 17 项场景与 L1～L3 分级后端协议退化） | 通过 `pnpm check:release`（纯 ESM `publint` + `attw`、`knip --strict`、体积 `< 6 KB gzip`），可独立对外发布使用 |
| **Phase 2：写侧三包正式封版** | 交付 `@onewrite/core`、`@onewrite/sqlite`、`@onewrite/testing` 与 `examples/desktop-doc-workspace`（覆盖表 A、表 B 全部 21 项场景） | 在 Node 22/24+ `node:sqlite` 与 Bun `bun:sqlite` 下全绿通过 `onBeforeCommit` 触发器对账与 `pnpm check:release`（体积 `< 12 KB gzip`） |
| **v1.1+ 按需扩展（非首版承诺）** | 待核心五包在生产应用稳定运行后，再按真实需求引入 `@electric-sql/pglite` 实测靶标扩展异步 Postgres 驱动或 IPC / MCP 投影包 | 绝不提前编写缺乏真实运行时验证的预留代码 |
