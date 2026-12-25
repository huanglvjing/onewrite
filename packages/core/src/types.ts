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

export declare namespace StandardSchemaV1 {
  export interface Types<Input = unknown, Output = Input> {
    readonly input: Input;
    readonly output: Output;
  }
  export interface Issue {
    readonly message: string;
    readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
  }
  export type Result<Output> =
    | { readonly value: Output; readonly issues?: undefined }
    | { readonly issues: readonly Issue[] };
  export type InferInput<S extends StandardSchemaV1> = NonNullable<
    S["~standard"]["types"]
  >["input"];
  export type InferOutput<S extends StandardSchemaV1> = NonNullable<
    S["~standard"]["types"]
  >["output"];
}

export type ErrorCode =
  | "INVALID_CONFIG"
  | "CYCLE_DETECTED"
  | "CASCADE_DEPTH_EXCEEDED"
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
  | "EXACT_LEDGER_OVERFLOW"
  | "EFFECT_EXECUTION_FAILED";

export type ExecutionMode = "normal" | "migration" | "test";
export type SystemState = "normal" | "readonly" | "maintenance";
export type EntityOp = "create" | "update" | "delete";

export interface RuntimeEnvironment {
  readonly now: () => number;
  readonly hrNow: () => number;
  readonly setTimeout: (cb: () => void, ms: number) => unknown;
  readonly clearTimeout: (handle: unknown) => void;
  readonly queueMicrotask: (cb: () => void) => void;
  readonly randomUUID: () => string;
}

export interface CoreLimitsConfig {
  readonly maxExactFactsPerTx?: number;
  readonly defaultCoalesceThreshold?: number;
  readonly maxCascadeDepth?: number;
  readonly ringBufferCapacity?: number;
  readonly defaultCoalesceWindowMs?: number;
  readonly slowAtomicPhaseWarnMs?: number;
  readonly defaultDrainTimeoutMs?: number;
  readonly defaultPrepareTimeoutMs?: number;
  readonly defaultIdempotencyTtlMs?: number;
  readonly defaultEffectMaxRetries?: number;
  readonly defaultEffectRetryBaseMs?: number;
}

export interface ResolvedCoreLimitsConfig {
  readonly maxExactFactsPerTx: number;
  readonly defaultCoalesceThreshold: number;
  readonly maxCascadeDepth: number;
  readonly ringBufferCapacity: number;
  readonly defaultCoalesceWindowMs: number;
  readonly slowAtomicPhaseWarnMs: number;
  readonly defaultDrainTimeoutMs: number;
  readonly defaultPrepareTimeoutMs: number;
  readonly defaultIdempotencyTtlMs: number;
  readonly defaultEffectMaxRetries: number;
  readonly defaultEffectRetryBaseMs: number;
}

export interface BaseActor {
  /** 已登录主体传非空字符串 ID；未登录匿名访客传 null */
  readonly id: string | null;
  readonly role: string;
  readonly scopeId?: string;
}

export interface OneWriteEnv<TMutators, TRawTx, TActor extends BaseActor = BaseActor> {
  readonly mutators: TMutators;
  readonly rawTx: TRawTx;
  readonly actor: TActor;
}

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
  entriesOf<TKey, TDetail = unknown>(
    res: ResourceDescriptor<string, TKey, any>
  ): readonly ExactFactEntry<TKey, TDetail>[];
  affectedKeysOf<TKey>(res: ResourceDescriptor<string, TKey, any>): readonly TKey[];
  isBulkSummary(res: ResourceDescriptor<string, any, any>): boolean;
  readonly entityVersions: Readonly<Record<string, number>>;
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
  /** 指定后严格仅推送或补拉该租户/作用域下的变更包，隔离其他租户的资源键与刷新风暴 */
  readonly scopeId?: string;
}

export interface ReadEnvelope<TData> {
  readonly epoch: string;
  readonly seq: number;
  readonly data: TData;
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

export interface DeriveEmitTarget {
  readonly resource: ResourceDescriptor<string, any, any>;
  readonly aspects?: readonly string[];
}

export interface DeriveAtomicRuleSpec<TMutators, TActor extends BaseActor> extends AtomicRuleBase {
  readonly phase: "derive";
  readonly emits: readonly DeriveEmitTarget[];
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
      readonly recordVersion: <TKey>(
        res: ResourceDescriptor<string, TKey, any>,
        key: TKey,
        newVersion: number
      ) => void;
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

export type AccessPolicy<TActor extends BaseActor, TInput> =
  | "public"
  | "authenticated"
  | { readonly roles: readonly TActor["role"][] }
  | ((params: { readonly actor: TActor; readonly input: TInput }) => boolean);

export interface ActionContext<TEnv extends OneWriteEnv<any, any, any>> {
  readonly mutators: TEnv["mutators"];
  readonly actor: TEnv["actor"];
  /** 编译期静态拒绝声明了异步 prepare 的子 Action */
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
  pin<TKey>(
    resource: ResourceDescriptor<string, TKey, any>,
    key: TKey,
    expectedVersion: number
  ): void;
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

export interface EffectWarning {
  readonly ruleId: string;
  readonly message: string;
}

export interface MutationReceipt<TOutput> {
  readonly data: TOutput;
  readonly epoch: string;
  readonly seq: number;
  readonly entityVersions: Readonly<Record<string, number>>;
  readonly idempotentReplay: boolean;
  readonly effectWarnings: readonly EffectWarning[];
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
  readonly onBeforeCommit?: (tx: TRawTx, facts: ExactFactView) => void;
  readonly onActionComplete?: (trace: ExecutionTrace) => void;
  readonly onSlowAtomicPhase?: (event: {
    readonly actionName: string;
    readonly durationMs: number;
    readonly thresholdMs: number;
    readonly actor: TActor;
  }) => void;
  readonly onEffectError?: (event: {
    readonly ruleId: string;
    readonly mode: "immediate" | "coalesced";
    readonly error: unknown;
    readonly attempts: number;
  }) => void;
  readonly onSubscriberError?: (event: {
    readonly error: unknown;
    readonly packet: ChangeStreamPacket;
  }) => void;
  readonly onRollbackError?: (event: {
    readonly actionName: string;
    readonly scope: "transaction" | "checkpoint";
    readonly error: unknown;
  }) => void;
}

export interface OneWriteConfig<
  TMutators,
  TRawTx,
  TActor extends BaseActor,
  TActions extends Record<string, ActionBlueprint<OneWriteEnv<TMutators, TRawTx, TActor>, any, any, any>>,
> {
  readonly driver: SyncUnitOfWorkDriver<TMutators, TRawTx, TActor>;
  readonly idempotencyStore?: SyncIdempotencyStore<NoInfer<TRawTx>>;
  readonly guards?: readonly GuardRuleSpec<NoInfer<TActor>>[];
  readonly atomicRules?: readonly AtomicRuleSpec<
    NoInfer<TMutators>,
    NoInfer<TRawTx>,
    NoInfer<TActor>
  >[];
  readonly effectRules?: readonly EffectRuleSpec<NoInfer<TActor>>[];
  readonly observer?: OneWriteObserver<NoInfer<TRawTx>, NoInfer<TActor>>;
  readonly limits?: CoreLimitsConfig;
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

export type ChangeCatchupResult =
  | { readonly status: "ok"; readonly packets: readonly ChangeStreamPacket[]; readonly currentSeq?: number }
  | { readonly status: "resync_required"; readonly currentEpoch: string; readonly currentSeq: number };

export interface OneWriteInstance<
  TEnv extends OneWriteEnv<any, any, any>,
  TActions extends Record<string, ActionBlueprint<TEnv, any, any, any>>,
> {
  readonly epoch: string;
  readonly seq: number;
  readonly actions: BoundActionsMap<TEnv, TActions>;
  setSystemState(state: SystemState): void;
  readEnvelope<T>(readFn: () => T extends PromiseLike<any> ? never : T): ReadEnvelope<T>;
  subscribe(
    listener: (packet: ChangeStreamPacket) => void,
    options?: StreamSubscribeOptions
  ): () => void;
  getChangesSince(
    clientEpoch: string,
    afterSeq: number,
    options?: StreamSubscribeOptions
  ): ChangeCatchupResult;
  drain(options?: { readonly timeoutMs?: number }): Promise<void>;
}
