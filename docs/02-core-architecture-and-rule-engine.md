# 第二卷：写侧受控执行壳与规则引擎详设（`@onewrite/core`）

本卷定义写侧首版（v1）内核 `@onewrite/core` 的完整架构：严格门禁执行序、默认拒绝（Fail-Closed）鉴权与匿名主体约定、服务端 `actor.scopeId` 注入、**4×4 全闭合 `(op, initialKey, key)` 账本净折叠代数**、`ctx.invoke` 嵌套语义、**经 `tsc 6.0.3 --strict` 实测编译通过且零 `any` 退化的完整 TypeScript 类型定义**及黄金示例。

---

## 一、 核心管线顺序与安全边界

### 1. 前置门禁严格执行序与受限上下文

每次调用 `await ow.actions[name](rawInput, meta)` 时，内核严格按以下顺序推进（消除“鉴权函数需要校验后强类型入参”的顺序矛盾）：

1. **运行态拦截**：检查实例是否处于 `draining`（停机排空中）、`maintenance` 或 `readonly` 状态。
2. **`requireOperationKey` 检查与原始入参哈希**：若 `spec.requireOperationKey === true` 而 `meta.operationKey` 缺失，立即抛 `VALIDATION_ERROR`；若携带了 `operationKey`，**对未经 Schema 转换的 `rawInput` 计算确定性流式哈希 `payloadHash`**（支持键值顺序无关的 `Map`/`Set`、循环引用检测抛 `VALIDATION_ERROR` 以及基于 32 位 `DataView` 混合的快速 `Uint8Array` 摘要，避免动态默认值如 `default(() => Date.now())` 破坏重试哈希一致性）。
3. **`StandardSchemaV1` 入参校验**：校验并解析出强类型 `parsedInput`（若校验失败立即抛 `VALIDATION_ERROR`）。
4. **默认拒绝（Fail-Closed）`AccessPolicy` 与全局 `GuardRule` 鉴权**：
   - 未登录匿名调用方约定传入 `actor: { id: null, role: "anonymous" }`；
   - `access: "public"`：放行任意 `actor`（含 `actor.id === null`）；
   - `access: "authenticated"`：要求 `typeof actor.id === "string" && actor.id.length > 0`，否则抛 `FORBIDDEN`；
   - `access: { roles: [...] }`：要求 `actor.id !== null` 且 `roles.includes(actor.role)`，否则抛 `FORBIDDEN`；
   - `access: ({ actor, input }) => boolean`：接收 `(actor, parsedInput)` 返回布尔值，`false` 则抛 `FORBIDDEN`；
   - 随后依次运行全局 `guards`（通过鉴权后才允许触碰下方的幂等表与 `Singleflight`，防止越权探测他人 `operationKey`）。
5. **租户复合幂等快查与内存 `Singleflight`**：以 `${actor.scopeId ?? "_default_"}::${actionName}::${operationKey}` 查重合并。
6. **可选锁外异步 `prepare(prepCtx, parsedInput)`**：在获取 SQLite 写锁前执行慢速外部 I/O，支持 `prepCtx.pin(Resource, key, ver)` 钉扎版本与超时 `AbortSignal`。
7. **同步事务工作单元（`BEGIN IMMEDIATE ... COMMIT`）**：
   - `ActionContext` **仅暴露 `{ mutators, actor, invoke, checkpoint, onRollback }`，不暴露裸 `tx`**；
   - `driver.createMutators(tx, journal, actor)` 直接将已认证的 `actor` 注入仓储，SQL 租户条件直接取自 `actor.scopeId`；
   - 依次执行：锁内复查 `idempotencyStore.findInTx` ──▶ 校验 `pin` 版本 ──▶ `Action.run` ──▶ 四阶段 `AtomicRule`（`derive` 超过 `maxCascadeDepth` 仍有待触发下游派生规则时立即抛 `CASCADE_DEPTH_EXCEEDED` 回滚，绝不静默截断 -> `version` -> `audit` -> `outbox`）──▶ `idempotencyStore.saveInTx` ──▶ **`observer.onBeforeCommit(tx, exactFacts)`（供测试期触发器对账器在提交前校验）** ──▶ `COMMIT`。
8. **提交后按租户隔离双通道分发**：`COMMIT` 成功后同步推进 `seq` 并将携带当前 `scopeId` 的批次写入 `512` 槽 `RingBuffer`，并行执行 `immediate` 规则（`await` 完成后更新 `markEffectsDone` 并向调用方返回 `MutationReceipt`）与按 `scopeId` 分桶的 `coalesced` 冷却合流推送。每个 `ow.subscribe` 监听器运行在独立同步/异步故障舱内，单个监听器抛错或返回 rejected Promise 绝不崩溃进程、不阻断后续监听器与 `drain()`，并上报至 `observer.onSubscriberError`。

### 2. `ctx.invoke(subAction, subInput)` 嵌套调用语义

在同步事务内部调用 `ctx.invoke(subAction, subInput)` 时遵循以下明确规则：
- **静态与运行时禁 `prepare`**：被嵌套调用的 `subAction` **不得声明异步 `prepare` 钩子**（在 TypeScript 类型层通过 `ActionBlueprint<TEnv, TIn, TOut, false>` 编译期直接拦截；运行时若强行传入亦立即抛 `NESTED_PREPARE_FORBIDDEN`）。
- **执行的步骤**：① 同步执行 `subAction.input` Schema 校验（若某异步 Schema 返回 Promise 则抛 `SYNC_TX_ASYNC_FORBIDDEN`）；② 执行 `subAction.access` 与全局 `guards` 鉴权；③ 开启 SQLite `SAVEPOINT` 并压入子账本栈帧运行 `subAction.run`：
  - 成功返回：`RELEASE SAVEPOINT`，将 `O(1)` 写时复制（Undo-Log）保存点栈帧归并入父栈帧，将子栈帧登记的 `onRollback` 补偿上移至父栈帧（以便外层事务后续失败时仍能回滚补偿），直接返回 `TOutput` 业务值；
  - 抛出异常：`ROLLBACK TO SAVEPOINT`，按 Undo-Log 精确撤销子栈帧的账本条目、实体版本号与 `derive` 增量触发信号（杜绝已回滚保存点误触发 `derive` 规则），在独立 `try/catch` 隔离舱内按 LIFO 逆序执行全部 `onRollback` 补偿（若补偿同步抛错或异步 reject，统一上报 `observer.onRollbackError` 并挂载非枚举属性 `suppressedRollbackErrors`，**始终原样重抛原始业务错误，绝不吞掉业务错误码或产生 `UnhandledPromiseRejection`**）。
- **跳过的步骤（仅由最外层根 Action 统一负责）**：跳过幂等查重与落盘、跳过四阶段 `AtomicRule`（待根事务末尾对合并后的净账本统一跑一次）、跳过 `seq` 递增与 `EffectRule`。

---

## 二、 4×4 全闭合 `(op, initialKey, key)` 账本净折叠代数

每个资源的不可变身份由 `serializeKey(key)` 唯一标识（仅含实体不可变主键如 `${k.tenantId}:${k.docId}`，可变父外键如 `folderId` 作为 `TKey` 对象属性保留）。账本对同一事务内同一 `serializedKey` 维护 `(op, initialKey -> key)`，覆盖全部 **4 种已有状态 × 4 种新事实 = 16 种组合**，非法序列立即抛 `INVALID_FACT_TRANSITION` 暴露 `mutator` 记账缺陷：

| 账本已有净状态 | 新记入 `create(K_new)` | 新记入 `update(K_new)` | 新记入 `move(K_from -> K_to)` | 新记入 `delete(K_del)` |
| :--- | :--- | :--- | :--- | :--- |
| **1. 无记录 `(none)`** | `(create, K_new -> K_new)`<br>`moved: false` | `(update, K_new -> K_new)`<br>`moved: false` | `(update, K_from -> K_to)`<br>`moved: P(K_from) ≠ P(K_to)` | `(delete, K_del -> K_del)`<br>`moved: false` |
| **2. `(create, K0 -> K1)`** | ❌ **抛 `INVALID_FACT_TRANSITION`**<br>（已存在实体禁止重复 create） | `(create, K_new -> K_new)`<br>`moved: false` | `(create, K_to -> K_to)`<br>`moved: false`（未在旧父级提交过） | **抵消归零 `(none)`**<br>（同事务建后即删，无净变更） |
| **3. `(update, K0 -> K1)`** | ❌ **抛 `INVALID_FACT_TRANSITION`**<br>（未删实体禁止 create） | `(update, K0 -> K_new)`<br>`moved: P(K0) ≠ P(K_new)` | `(update, K0 -> K_to)`<br>`moved: P(K0) ≠ P(K_to)`（暂态中间目录不失效） | `(delete, K0 -> K0)`<br>`moved: false`（精准失效事务前起始父级 `K0`） |
| **4. `(delete, K0 -> K0)`** | **`(update, K0 -> K_new)`**<br>`moved: P(K0) ≠ P(K_new)`<br>（同主键先删后建 / `REPLACE` 语义） | ❌ **抛 `INVALID_FACT_TRANSITION`**<br>（已删实体禁止 update） | ❌ **抛 `INVALID_FACT_TRANSITION`**<br>（已删实体禁止 move） | ❌ **抛 `INVALID_FACT_TRANSITION`**<br>（已删实体禁止重复 delete） |

*(表中 $P(K)$ 表示经 `belongsTo.mapKey(K)` 提取并序列化后的父级键。提交后投影父级失效时：`create` 通知 $P(\text{key})$，`delete` 通知 $P(\text{initialKey})$，`update` 同时通知 $P(\text{initialKey}) \cup P(\text{key})$。)*

- **版本递增职责二选一规范**：主编辑行推荐在 `mutator` SQL 内联执行 `SET version = ? WHERE id = ? AND version = ?`（模式 A）；聚合父资源推荐由 `phase: "version"` 规则在事务末尾合并执行 1 次版本递增并调用 `recordVersion` 回填（模式 B），同一资源禁止混用。

---

## 三、 `@onewrite/core` 完整 TypeScript 契约定义（经 `tsc 6.0.3 --strict` 实测验证）

> **关于泛型推断的关键工程设计**：若将配置类型写成 `OneWriteConfig<TEnv>` 并通过 `TEnv["rawTx"]` 索引访问匹配驱动，TypeScript 无法从索引访问位置反推 `TEnv`，会导致 `tx / actor / mutators` 静默退化为 `any` 或 `unknown`。因此，`createOneWrite` **直接以 `driver: SyncUnitOfWorkDriver<TMutators, TRawTx, TActor>` 作为唯一正向推断锚点**，其余字段全部包裹 `NoInfer<...>`；同时独立文件定义规则与动作统一采用对称柯里化 `<AppEnv>()(spec)`。

```typescript
// ==================== 1. Standard Schema V1 最小内置类型 ====================
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown
    ) => StandardSchemaV1.Result<Output> | Promise<StandardSchemaV1.Result<Output>>;
    readonly types?: StandardSchemaV1.Types<Input, Output> | undefined;
  };
}
export namespace StandardSchemaV1 {
  export interface Types<Input = unknown, Output = Input> {
    readonly input: Input;
    readonly output: Output;
  }
  export type Result<Output> =
    | { readonly value: Output; readonly issues?: undefined }
    | { readonly issues: readonly { readonly message: string; readonly path?: readonly PropertyKey[] }[] };
  export type InferInput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["input"];
  export type InferOutput<S extends StandardSchemaV1> = NonNullable<S["~standard"]["types"]>["output"];
}

// ==================== 2. 错误码、主体与环境打包类型 ====================
export type ErrorCode =
  | "INVALID_CONFIG"
  | "CYCLE_DETECTED"
  | "INVALID_FACT_TRANSITION"
  | "NESTED_PREPARE_FORBIDDEN"
  | "READONLY_MODE"
  | "MAINTENANCE_MODE"
  | "DRAINING"
  | "VALIDATION_ERROR"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "PREPARE_TIMEOUT"
  | "REVISION_CONFLICT"
  | "IDEMPOTENCY_PAYLOAD_MISMATCH"
  | "SYNC_TX_ASYNC_FORBIDDEN"
  | "UNDECLARED_DERIVE_EMIT"
  | "CASCADE_DEPTH_EXCEEDED"
  | "EXACT_LEDGER_OVERFLOW"
  | "EFFECT_EXECUTION_FAILED";

export type ExecutionMode = "normal" | "migration" | "test";
export type SystemState = "normal" | "readonly" | "maintenance";
export type EntityOp = "create" | "update" | "delete";

export class OneWriteError extends Error {
  readonly code: ErrorCode;
  readonly remoteVersion?: number;
  readonly remoteValue?: unknown;
  readonly committed?: boolean;
  readonly suppressedRollbackErrors?: readonly unknown[];
  static readonly Code: Readonly<{ [K in ErrorCode]: K }>;
  constructor(
    code: ErrorCode,
    message: string,
    options?: { cause?: unknown; remoteVersion?: number; remoteValue?: unknown; committed?: boolean }
  );
  static is(err: unknown): err is OneWriteError;
  static validationError(message: string): OneWriteError;
  static forbidden(message: string): OneWriteError;
  static notFound(resource: string, key: string): OneWriteError;
  static cascadeDepthExceeded(maxDepth: number): OneWriteError;
  static revisionConflict(
    resource: string,
    key: string,
    snapshot?: { readonly remoteVersion: number; readonly remoteValue?: unknown }
  ): OneWriteError;
}

export interface BaseActor {
  /** 已登录主体传非空字符串 ID；未登录匿名访客传 null */
  readonly id: string | null;
  readonly role: string;
  readonly scopeId?: string;
}

export interface OneWriteEnv<
  TMutators,
  TRawTx,
  TActor extends BaseActor = BaseActor,
> {
  readonly mutators: TMutators;
  readonly rawTx: TRawTx;
  readonly actor: TActor;
}

// ==================== 3. 资源描述符、变更记录与同步工作单元驱动 SPI ====================
export interface ParentEdge<TChildKey, TParentKey = any> {
  readonly resource: ResourceDescriptor<string, TParentKey, any>;
  readonly mapKey: (childKey: TChildKey) => TParentKey;
}

export interface ResourceConfig<TKey, TRawTx = any> {
  readonly serializeKey: (key: TKey) => string;
  readonly readVersion?: (tx: TRawTx, key: TKey) => number | undefined | null;
  readonly belongsTo?: Readonly<Record<string, ParentEdge<TKey>>>;
  readonly cascadesTo?: readonly ResourceDescriptor<string, any, any>[];
  readonly coalesceThreshold?: number;
}

export interface ResourceDescriptor<TName extends string, TKey, TRawTx = any> {
  readonly name: TName;
  readonly config: ResourceConfig<TKey, TRawTx>;
}

export type FactRecord<TKey = any, TDetail = unknown> =
  | {
      readonly kind: "touch";
      readonly resource: ResourceDescriptor<string, TKey, any>;
      readonly key: TKey;
      readonly op: EntityOp;
      readonly aspects?: readonly string[];
      readonly entityVersion?: number;
      readonly detail?: TDetail;
    }
  | {
      readonly kind: "move";
      readonly resource: ResourceDescriptor<string, TKey, any>;
      readonly from: TKey;
      readonly to: TKey;
      readonly aspects?: readonly string[];
      readonly entityVersion?: number;
      readonly detail?: TDetail;
    };

export interface FactJournal {
  record(fact: FactRecord | readonly FactRecord[] | null | undefined): void;
}

export type SavepointRunner<TRawTx> = <S>(spFn: (nestedTx: TRawTx) => S) => S;

export interface SyncUnitOfWorkDriver<TMutators, TRawTx, TActor extends BaseActor> {
  runTransaction<T>(fn: (tx: TRawTx, runSavepoint: SavepointRunner<TRawTx>) => T): T;
  createMutators(tx: TRawTx, journal: FactJournal, actor: TActor): TMutators;
}

// ==================== 4. 双层账本读取视图与跨进程线协议 ====================
export interface ExactFactEntry<TKey, TDetail = unknown> {
  readonly serializedKey: string;
  readonly initialKey: TKey;
  readonly key: TKey;
  readonly op: EntityOp;
  readonly moved: boolean;
  readonly aspects: ReadonlySet<string>;
  readonly entityVersion?: number;
  readonly detail?: TDetail;
}

export interface ExactFactView {
  entriesOf<TKey, TDetail = unknown>(res: ResourceDescriptor<string, TKey, any>): readonly ExactFactEntry<TKey, TDetail>[];
  affectedKeysOf<TKey>(res: ResourceDescriptor<string, TKey, any>): readonly TKey[];
  isBulkSummary(res: ResourceDescriptor<string, any, any>): boolean;
  readonly entityVersions: Readonly<Record<string, number>>;
}

export interface CommittedChangeBatch {
  readonly epoch: string;
  readonly scopeId: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  affectedKeysOf<TKey>(res: ResourceDescriptor<string, TKey, any>): readonly TKey[];
  match<TKey, R>(
    res: ResourceDescriptor<string, TKey, any>,
    handlers: {
      readonly onExact: (keys: readonly TKey[]) => R;
      readonly onWildcard: (parentScopes: readonly string[]) => R;
    }
  ): R;
  toWirePacket(): ChangeStreamPacket;
}

export type ResourceChangeWire =
  | { readonly resource: string; readonly kind: "exact"; readonly keys: readonly string[] }
  | { readonly resource: string; readonly kind: "wildcard"; readonly scopes: readonly string[] };

export interface ChangeStreamPacket {
  readonly epoch: string;
  readonly scopeId: string;
  readonly fromSeq: number;
  readonly toSeq: number;
  readonly changes: readonly ResourceChangeWire[];
}

export interface StreamSubscribeOptions {
  /** 指定后仅投递或补拉匹配该租户/工作区 scopeId 的变更包 */
  readonly scopeId?: string;
}

export interface ReadEnvelope<TData> {
  readonly epoch: string;
  readonly seq: number;
  readonly data: TData;
}

// ==================== 5. 三阶规则契约（Guard / Atomic / Effect） ====================
export interface RuleExecutionMeta<TActor extends BaseActor> {
  readonly actionName: string;
  readonly actor: TActor;
  readonly mode: ExecutionMode;
  readonly operationKey?: string;
}

export interface GuardRuleSpec<TActor extends BaseActor> {
  readonly id: string;
  readonly check: (params: {
    readonly actionName: string;
    readonly input: unknown;
    readonly actor: TActor;
    readonly mode: ExecutionMode;
  }) => void;
}

interface AtomicRuleBase {
  readonly id: string;
  readonly watch: readonly ResourceDescriptor<string, any, any>[];
  readonly watchAspects?: readonly string[];
  readonly ops?: readonly EntityOp[];
  readonly after?: readonly string[];
  readonly skipInModes?: readonly ExecutionMode[];
  readonly allowBulkSummary?: boolean;
}

export interface DeriveAtomicRuleSpec<TMutators, TActor extends BaseActor> extends AtomicRuleBase {
  readonly phase: "derive";
  readonly emits: readonly {
    readonly resource: ResourceDescriptor<string, any, any>;
    readonly aspects?: readonly string[];
  }[];
  readonly run: (
    ctx: { readonly mutators: TMutators; readonly actor: TActor },
    facts: ExactFactView,
    meta: RuleExecutionMeta<TActor>
  ) => void;
}

export interface VersionAtomicRuleSpec<TRawTx, TActor extends BaseActor> extends AtomicRuleBase {
  readonly phase: "version";
  readonly run: (
    ctx: {
      readonly tx: TRawTx;
      readonly recordVersion: <TKey>(res: ResourceDescriptor<string, TKey, any>, key: TKey, newVersion: number) => void;
    },
    facts: ExactFactView,
    meta: RuleExecutionMeta<TActor>
  ) => void;
}

export interface TerminalAtomicRuleSpec<TRawTx, TActor extends BaseActor> extends AtomicRuleBase {
  readonly phase: "audit" | "outbox";
  readonly run: (tx: TRawTx, facts: ExactFactView, meta: RuleExecutionMeta<TActor>) => void;
}

export type AtomicRuleSpec<TMutators, TRawTx, TActor extends BaseActor> =
  | DeriveAtomicRuleSpec<TMutators, TActor>
  | VersionAtomicRuleSpec<TRawTx, TActor>
  | TerminalAtomicRuleSpec<TRawTx, TActor>;

export type EffectDelivery =
  | { readonly mode: "immediate"; readonly onFailure?: "warn" | "throw" }
  | { readonly mode: "coalesced"; readonly windowMs?: number };

export interface EffectRuleSpec<TActor extends BaseActor> {
  readonly id: string;
  readonly watch: readonly ResourceDescriptor<string, any, any>[];
  readonly delivery: EffectDelivery;
  readonly skipInModes?: readonly ExecutionMode[];
  readonly retry?: { readonly maxRetries?: number; readonly baseDelayMs?: number };
  readonly run: (batch: CommittedChangeBatch, meta?: RuleExecutionMeta<TActor>) => void | Promise<void>;
}

// ==================== 6. Action 契约（静态拦截带 prepare 的嵌套 invoke） ====================
export type AccessPolicy<TActor extends BaseActor, TInput> =
  | "public"
  | "authenticated"
  | { readonly roles: readonly TActor["role"][] }
  | ((params: { readonly actor: TActor; readonly input: TInput }) => boolean);

export interface ActionContext<TEnv extends OneWriteEnv<any, any, any>> {
  readonly mutators: TEnv["mutators"];
  readonly actor: TEnv["actor"];
  /** 编译期静态限制：仅可嵌套调用 THasPrepare = false 的同步子 Action */
  invoke<TInput, TOutput>(
    action: ActionBlueprint<TEnv, TInput, TOutput, false>,
    input: TInput
  ): TOutput;
  checkpoint<S>(fn: (subCtx: ActionContext<TEnv>) => S): S;
  onRollback(compensate: () => void | Promise<void>): void;
}

export interface PrepareContext<TActor extends BaseActor> {
  readonly actor: TActor;
  readonly signal: AbortSignal;
  pin<TKey>(resource: ResourceDescriptor<string, TKey, any>, key: TKey, expectedVersion: number): void;
}

export interface ActionSpec<
  TEnv extends OneWriteEnv<any, any, any>,
  TSchema extends StandardSchemaV1,
  TOutput,
  TPrepared = undefined,
> {
  readonly description?: string;
  readonly access: AccessPolicy<TEnv["actor"], StandardSchemaV1.InferOutput<TSchema>>;
  readonly input: TSchema;
  readonly requireOperationKey?: boolean;
  readonly prepare?: (
    ctx: PrepareContext<TEnv["actor"]>,
    input: StandardSchemaV1.InferOutput<TSchema>
  ) => Promise<TPrepared>;
  readonly run: (
    ctx: ActionContext<TEnv>,
    input: StandardSchemaV1.InferOutput<TSchema>,
    prepared: TPrepared
  ) => TOutput;
}

export interface ActionBlueprint<
  TEnv extends OneWriteEnv<any, any, any>,
  TInput,
  TOutput,
  THasPrepare extends boolean = boolean,
> {
  readonly "~env"?: (env: TEnv) => TEnv;
  readonly hasPrepare: THasPrepare;
  readonly spec: ActionSpec<TEnv, StandardSchemaV1<TInput, any>, TOutput, any>;
}

// ==================== 7. 回执、幂等存储、onBeforeCommit 钩子与实例门面 ====================
export interface ExecutionTrace {
  readonly actionName: string;
  readonly actorId: string | null;
  readonly scopeId: string;
  readonly mode: ExecutionMode;
  readonly durationMs: number;
  readonly atomicDurationMs: number;
  readonly triggeredAtomicRules: readonly string[];
  readonly triggeredImmediateEffects: readonly string[];
}

export interface MutationReceipt<TOutput> {
  readonly data: TOutput;
  readonly epoch: string;
  readonly seq: number;
  readonly entityVersions: Readonly<Record<string, number>>;
  readonly idempotentReplay: boolean;
  readonly effectWarnings: readonly { readonly ruleId: string; readonly message: string }[];
  readonly trace: ExecutionTrace;
}

export interface ActionCallMeta<TActor extends BaseActor> {
  readonly actor: TActor;
  readonly operationKey?: string;
  readonly mode?: ExecutionMode;
  readonly signal?: AbortSignal;
}

export interface StoredIdempotencyRecord {
  readonly compositeKey: string;
  readonly payloadHash: string;
  readonly receiptEncoded: string;
  readonly batchEncoded: string;
  readonly effectsDone: boolean;
  readonly expiresAt: number;
}

export interface SyncIdempotencyStore<TRawTx> {
  find(compositeKey: string, nowMs: number): StoredIdempotencyRecord | undefined;
  findInTx(tx: TRawTx, compositeKey: string, nowMs: number): StoredIdempotencyRecord | undefined;
  saveInTx(tx: TRawTx, record: StoredIdempotencyRecord, nowMs: number): { readonly inserted: boolean };
  markEffectsDone(compositeKey: string): void;
}

export interface OneWriteObserver<TRawTx, TActor extends BaseActor> {
  /** 在事务提交前（AtomicRule 与幂等落盘完成后）同步触发，供 @onewrite/testing 触发器对账器接入；抛错即回滚 */
  readonly onBeforeCommit?: (tx: TRawTx, facts: ExactFactView) => void;
  readonly onActionComplete?: (trace: ExecutionTrace) => void;
  readonly onSlowAtomicPhase?: (event: { readonly actionName: string; readonly durationMs: number; readonly thresholdMs: number; readonly actor: TActor }) => void;
  readonly onEffectError?: (event: { readonly ruleId: string; readonly mode: "immediate" | "coalesced"; readonly error: unknown; readonly attempts: number }) => void;
  readonly onSubscriberError?: (event: { readonly error: unknown; readonly packet: ChangeStreamPacket }) => void;
  readonly onRollbackError?: (event: { readonly actionName: string; readonly scope: "root" | "checkpoint"; readonly error: unknown }) => void;
}

/** 直接以 driver 的三个泛型参数为唯一推断源，其余槽位使用 NoInfer 防止逆向退化为 any */
export interface OneWriteConfig<
  TMutators,
  TRawTx,
  TActor extends BaseActor,
  TActions extends Record<string, ActionBlueprint<OneWriteEnv<TMutators, TRawTx, TActor>, any, any, any>>,
> {
  readonly driver: SyncUnitOfWorkDriver<TMutators, TRawTx, TActor>;
  readonly idempotencyStore?: SyncIdempotencyStore<NoInfer<TRawTx>>;
  readonly guards?: readonly GuardRuleSpec<NoInfer<TActor>>[];
  readonly atomicRules?: readonly AtomicRuleSpec<NoInfer<TMutators>, NoInfer<TRawTx>, NoInfer<TActor>>[];
  readonly effectRules?: readonly EffectRuleSpec<NoInfer<TActor>>[];
  readonly observer?: OneWriteObserver<NoInfer<TRawTx>, NoInfer<TActor>>;
  readonly limits?: Partial<CoreLimitsConfig>;
  readonly env?: RuntimeEnvironment;
  readonly actions: TActions;
}

export type BoundActionsMap<
  TEnv extends OneWriteEnv<any, any, any>,
  TActions extends Record<string, ActionBlueprint<TEnv, any, any, any>>,
> = {
  readonly [K in keyof TActions]: TActions[K] extends ActionBlueprint<TEnv, infer TIn, infer TOut, any>
    ? (input: TIn, meta: ActionCallMeta<TEnv["actor"]>) => Promise<MutationReceipt<TOut>>
    : never;
};

export interface OneWriteInstance<
  TEnv extends OneWriteEnv<any, any, any>,
  TActions extends Record<string, ActionBlueprint<TEnv, any, any, any>>,
> {
  readonly epoch: string;
  readonly seq: number;
  readonly actions: BoundActionsMap<TEnv, TActions>;
  setSystemState(state: SystemState): void;
  /** 仅接收同步读取函数（编译期拒绝 async 函数），在同一事件循环回合内原子完成 { epoch, seq } 采样与 SQLite 快照读取 */
  readEnvelope<T>(readFn: () => T extends PromiseLike<any> ? never : T): ReadEnvelope<T>;
  subscribe(
    listener: (packet: ChangeStreamPacket) => void | Promise<void>,
    options?: StreamSubscribeOptions
  ): () => void;
  getChangesSince(
    clientEpoch: string,
    afterSeq: number,
    options?: StreamSubscribeOptions
  ):
    | { readonly status: "ok"; readonly packets: readonly ChangeStreamPacket[] }
    | { readonly status: "resync_required"; readonly currentEpoch: string; readonly currentSeq: number };
  drain(options?: { readonly timeoutMs?: number }): Promise<void>;
}

// ==================== 8. 唯一 8 个公开运行时导出签名 ====================
export declare function defineResource<TName extends string, TKey, TRawTx = any>(
  name: TName,
  config: ResourceConfig<TKey, TRawTx>
): ResourceDescriptor<TName, TKey, TRawTx>;

export declare function trackMutator<TArgs extends readonly unknown[], TResult>(
  journal: FactJournal,
  spec: {
    readonly run: (...args: TArgs) => TResult;
    readonly record: (args: TArgs, result: TResult) => FactRecord | readonly FactRecord[] | null | undefined;
  }
): (...args: TArgs) => TResult;

export declare function defineGuardRule<TEnv extends OneWriteEnv<any, any, any>>(): (
  spec: GuardRuleSpec<TEnv["actor"]>
) => GuardRuleSpec<TEnv["actor"]>;

export declare function defineAtomicRule<TEnv extends OneWriteEnv<any, any, any>>(): (
  spec: AtomicRuleSpec<TEnv["mutators"], TEnv["rawTx"], TEnv["actor"]>
) => AtomicRuleSpec<TEnv["mutators"], TEnv["rawTx"], TEnv["actor"]>;

export declare function defineEffectRule<TEnv extends OneWriteEnv<any, any, any>>(): (
  spec: EffectRuleSpec<TEnv["actor"]>
) => EffectRuleSpec<TEnv["actor"]>;

export declare function defineAction<TEnv extends OneWriteEnv<any, any, any>>(): {
  <TSchema extends StandardSchemaV1, TOutput>(
    spec: ActionSpec<TEnv, TSchema, TOutput, undefined> & { readonly prepare?: undefined }
  ): ActionBlueprint<TEnv, StandardSchemaV1.InferInput<TSchema>, TOutput, false>;
  <TSchema extends StandardSchemaV1, TOutput, TPrepared>(
    spec: ActionSpec<TEnv, TSchema, TOutput, TPrepared> & {
      readonly prepare: (ctx: PrepareContext<TEnv["actor"]>, input: StandardSchemaV1.InferOutput<TSchema>) => Promise<TPrepared>;
    }
  ): ActionBlueprint<TEnv, StandardSchemaV1.InferInput<TSchema>, TOutput, true>;
};

export declare function createOneWrite<
  TMutators,
  TRawTx,
  TActor extends BaseActor,
  const TActions extends Record<string, ActionBlueprint<OneWriteEnv<NoInfer<TMutators>, NoInfer<TRawTx>, NoInfer<TActor>>, any, any, any>>,
>(
  config: OneWriteConfig<TMutators, TRawTx, TActor, TActions>
): OneWriteInstance<OneWriteEnv<TMutators, TRawTx, TActor>, TActions>;
```

---

## 四、 端到端黄金示例（经 `tsc 6.0.3 --strict` 实测编译通过）

```typescript
import { z } from "zod";
import {
  createOneWrite, defineResource, trackMutator,
  defineAtomicRule, defineEffectRule, defineAction, OneWriteError,
  type BaseActor, type FactJournal, type OneWriteEnv,
} from "@onewrite/core";
import { createSqliteDriver, createSqliteIdempotencyStore, type SyncSqlDatabase } from "@onewrite/sqlite";

export interface AppActor extends BaseActor {
  readonly id: string;
  readonly role: "member" | "admin";
  readonly scopeId: string;
}

export const FolderRes = defineResource("folder", {
  serializeKey: (k: { tenantId: string; folderId: string }) => `${k.tenantId}:${k.folderId}`,
});
export const DocRes = defineResource("doc", {
  serializeKey: (k: { tenantId: string; folderId: string; docId: string }) => `${k.tenantId}:${k.docId}`,
  readVersion: (tx: SyncSqlDatabase, k) => {
    const row = tx.prepare("SELECT version FROM docs WHERE tenant_id = ? AND id = ?")
                  .get(k.tenantId, k.docId) as { version: number } | null | undefined;
    return row == null ? undefined : row.version;
  },
  belongsTo: {
    folder: { resource: FolderRes, mapKey: (k) => ({ tenantId: k.tenantId, folderId: k.folderId }) },
  },
});

export function createAppMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: AppActor) {
  return {
    docs: {
      move: trackMutator(journal, {
        run: (p: { docId: string; toFolderId: string; expectedVer: number }) => {
          const current = tx.prepare("SELECT folder_id, version FROM docs WHERE tenant_id = ? AND id = ?")
                            .get(actor.scopeId, p.docId) as { folder_id: string; version: number } | null | undefined;
          if (current == null) throw OneWriteError.notFound("doc", p.docId);
          if (current.version !== p.expectedVer) {
            throw OneWriteError.revisionConflict("doc", p.docId, {
              remoteVersion: current.version,
              remoteValue: current.folder_id,
            });
          }
          if (current.folder_id === p.toFolderId) {
            return { changed: false as const, newVersion: current.version };
          }
          const nextVersion = current.version + 1;
          // 同时带上 AND version = ? 并校验 changes，使示例在迁移至多连接 READ COMMITTED 数据库时同样不发生丢失更新
          const res = tx.prepare("UPDATE docs SET folder_id = ?, version = ? WHERE tenant_id = ? AND id = ? AND version = ?")
                        .run(p.toFolderId, nextVersion, actor.scopeId, p.docId, p.expectedVer);
          if (Number(res.changes) === 0) {
            throw OneWriteError.revisionConflict("doc", p.docId);
          }
          return { changed: true as const, fromFolderId: current.folder_id, newVersion: nextVersion };
        },
        record: ([p], res) => res.changed ? {
          kind: "move",
          resource: DocRes,
          entityVersion: res.newVersion,
          from: { tenantId: actor.scopeId, folderId: res.fromFolderId, docId: p.docId },
          to:   { tenantId: actor.scopeId, folderId: p.toFolderId,     docId: p.docId },
          detail: { movedFrom: res.fromFolderId, movedTo: p.toFolderId },
        } : null,
      }),
    },
  };
}
export type AppEnv = OneWriteEnv<ReturnType<typeof createAppMutators>, SyncSqlDatabase, AppActor>;

export const moveDoc = defineAction<AppEnv>()({
  description: "跨文件夹移动文档",
  access: { roles: ["member", "admin"] },
  requireOperationKey: true,
  input: z.object({ docId: z.string(), toFolderId: z.string(), expectedVer: z.number().int() }),
  run: (ctx, input) => ctx.mutators.docs.move(input),
});

// 独立文件定义规则：显式绑定 <AppEnv>()，tx 自动精确推断为 SyncSqlDatabase，meta.actor 精确推断为 AppActor
export const auditDocRule = defineAtomicRule<AppEnv>()({
  id: "atomic:audit-doc",
  phase: "audit",
  watch: [DocRes],
  run: (tx, facts, meta) => {
    for (const entry of facts.entriesOf(DocRes)) {
      tx.prepare("INSERT INTO audit_logs (tenant_id, actor_id, doc_id, op, detail_json) VALUES (?, ?, ?, ?, ?)")
        .run(meta.actor.scopeId, meta.actor.id, entry.key.docId, entry.op, JSON.stringify(entry.detail ?? null));
    }
  },
});

export function buildAppOneWrite(db: SyncSqlDatabase, redis: { del: (keys: string[]) => Promise<void> }) {
  return createOneWrite({
    driver: createSqliteDriver(db, createAppMutators),
    idempotencyStore: createSqliteIdempotencyStore(db),
    atomicRules: [auditDocRule],
    effectRules: [
      defineEffectRule<AppEnv>()({
        id: "effect:purge-folder-redis",
        watch: [FolderRes],
        delivery: { mode: "immediate", onFailure: "throw" },
        run: async (batch) => {
          const keys = batch.affectedKeysOf(FolderRes).map((f) => `cache:${f.tenantId}:folder:${f.folderId}`);
          if (keys.length > 0) await redis.del(keys);
        },
      }),
    ],
    actions: { "doc.move": moveDoc },
  });
}
```
