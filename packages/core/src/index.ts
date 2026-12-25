// 唯一公开出口：严格仅导出 8 个运行时符号与公共类型契约
export { defineAction } from "./action.ts";
export { OneWriteError } from "./errors.ts";
export { trackMutator } from "./mutator.ts";
export { createOneWrite } from "./onewrite.ts";
export { defineResource } from "./resource.ts";
export { defineAtomicRule, defineEffectRule, defineGuardRule } from "./rules.ts";

export type { DefineActionFactory } from "./action.ts";
export type { OneWriteErrorOptions } from "./errors.ts";
export type {
  AccessPolicy,
  ActionBlueprint,
  ActionCallMeta,
  ActionContext,
  ActionSpec,
  AtomicRuleSpec,
  BaseActor,
  BoundActionsMap,
  ChangeCatchupResult,
  ChangeStreamPacket,
  CommittedChangeBatch,
  CoreLimitsConfig,
  DeriveAtomicRuleSpec,
  DeriveEmitTarget,
  EffectDelivery,
  EffectRuleSpec,
  EffectWarning,
  EntityOp,
  ErrorCode,
  ExactFactEntry,
  ExactFactView,
  ExecutionMode,
  ExecutionTrace,
  FactJournal,
  FactRecord,
  GuardRuleSpec,
  MutationReceipt,
  OneWriteConfig,
  OneWriteEnv,
  OneWriteInstance,
  OneWriteObserver,
  ParentEdge,
  PrepareContext,
  ReadEnvelope,
  ResolvedCoreLimitsConfig,
  ResourceChangeWire,
  ResourceConfig,
  ResourceDescriptor,
  RuleExecutionMeta,
  RuntimeEnvironment,
  SavepointRunner,
  StandardSchemaV1,
  StoredIdempotencyRecord,
  StreamSubscribeOptions,
  SyncIdempotencyStore,
  SyncUnitOfWorkDriver,
  SystemState,
  TerminalAtomicRuleSpec,
  VersionAtomicRuleSpec,
} from "./types.ts";
