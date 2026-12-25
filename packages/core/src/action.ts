import type {
  ActionBlueprint,
  ActionSpec,
  OneWriteEnv,
  PrepareContext,
  StandardSchemaV1,
} from "./types.ts";

export interface DefineActionFactory<TEnv extends OneWriteEnv<any, any, any>> {
  <TSchema extends StandardSchemaV1, TOutput>(
    spec: ActionSpec<TEnv, TSchema, TOutput, undefined> & { readonly prepare?: undefined }
  ): ActionBlueprint<TEnv, StandardSchemaV1.InferInput<TSchema>, TOutput, false>;
  <TSchema extends StandardSchemaV1, TOutput, TPrepared>(
    spec: ActionSpec<TEnv, TSchema, TOutput, TPrepared> & {
      readonly prepare: (
        ctx: PrepareContext<TEnv["actor"]>,
        input: StandardSchemaV1.InferOutput<TSchema>
      ) => Promise<TPrepared>;
    }
  ): ActionBlueprint<TEnv, StandardSchemaV1.InferInput<TSchema>, TOutput, true>;
}

export function defineAction<
  TEnv extends OneWriteEnv<any, any, any>,
>(): DefineActionFactory<TEnv> {
  const factory = <TSchema extends StandardSchemaV1, TOutput, TPrepared>(
    spec: ActionSpec<TEnv, TSchema, TOutput, TPrepared>
  ): ActionBlueprint<TEnv, StandardSchemaV1.InferInput<TSchema>, TOutput, boolean> => {
    return Object.freeze({
      hasPrepare: typeof spec.prepare === "function",
      spec: spec as unknown as ActionSpec<
        TEnv,
        StandardSchemaV1<StandardSchemaV1.InferInput<TSchema>, any>,
        TOutput,
        any
      >,
    });
  };
  return factory as DefineActionFactory<TEnv>;
}
