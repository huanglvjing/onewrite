import {
  OneWriteError,
  type ActionBlueprint,
  type BaseActor,
  type OneWriteEnv,
  type OneWriteInstance,
} from "@onewrite/core";

export interface ActionCatalogProbe<TActionName extends string = string> {
  readonly actionName: TActionName;
  readonly validSampleInput: unknown;
  /** 可选：用于验证写失败回滚零泄漏的非法/抛错入参 */
  readonly failingInput?: unknown;
  readonly authorizedActor?: BaseActor;
}

export interface VerifyActionCatalogOptions<
  TEnv extends OneWriteEnv<any, any, any>,
  TActions extends Record<string, ActionBlueprint<TEnv, any, any, any>>,
> {
  readonly actions: TActions;
  readonly instance?: OneWriteInstance<TEnv, TActions>;
  readonly anonymousActor?: TEnv["actor"];
  readonly probes?: readonly ActionCatalogProbe<Extract<keyof TActions, string>>[];
}

export interface CatalogVerificationReport {
  readonly verifiedActions: readonly string[];
  readonly publicActions: readonly string[];
  readonly protectedActions: readonly string[];
  readonly executedProbes: number;
}

export async function verifyActionCatalog<
  TEnv extends OneWriteEnv<any, any, any>,
  TActions extends Record<string, ActionBlueprint<TEnv, any, any, any>>,
>(options: VerifyActionCatalogOptions<TEnv, TActions>): Promise<CatalogVerificationReport> {
  const verifiedActions: string[] = [];
  const publicActions: string[] = [];
  const protectedActions: string[] = [];

  for (const [name, blueprint] of Object.entries(options.actions)) {
    const policy = blueprint?.spec?.access;
    if (policy === undefined || policy === null) {
      throw new OneWriteError(
        "INVALID_CONFIG",
        `Catalog verification failed: Action "${name}" is missing a mandatory Fail-Closed access policy.`
      );
    }

    if (policy === "public") {
      publicActions.push(name);
    } else if (policy === "authenticated" || typeof policy === "function") {
      protectedActions.push(name);
    } else if (
      typeof policy === "object" &&
      Array.isArray(policy.roles) &&
      policy.roles.length > 0
    ) {
      protectedActions.push(name);
    } else {
      throw new OneWriteError(
        "INVALID_CONFIG",
        `Catalog verification failed: Action "${name}" has an invalid or empty access policy.`
      );
    }
    verifiedActions.push(name);
  }

  let executedProbes = 0;
  if (options.instance && options.probes && options.probes.length > 0) {
    const ow = options.instance;
    const anonActor = (options.anonymousActor ?? {
      id: null,
      role: "anonymous",
      scopeId: "_anon_",
    }) as TEnv["actor"];

    let leakedPackets = 0;
    const unsubscribe = ow.subscribe(() => {
      leakedPackets += 1;
    });

    try {
      for (const probe of options.probes) {
        const bp = options.actions[probe.actionName];
        if (!bp) {
          throw new OneWriteError(
            "INVALID_CONFIG",
            `Catalog probe references unknown action "${probe.actionName}".`
          );
        }
        const boundFn = (ow.actions as Record<string, any>)[probe.actionName] as (
          input: unknown,
          meta: { actor: TEnv["actor"]; operationKey?: string }
        ) => Promise<unknown>;

        // 1. Unauthorized anonymous actor rejection probe on non-public actions
        if (bp.spec.access !== "public" && typeof bp.spec.access !== "function") {
          const seqBefore = ow.seq;
          const packetsBefore = leakedPackets;
          let caught: unknown;
          try {
            await boundFn(probe.validSampleInput, {
              actor: anonActor,
              operationKey: "catalog-probe-anon",
            });
          } catch (err: unknown) {
            caught = err;
          }
          if (!OneWriteError.is(caught) || caught.code !== "FORBIDDEN") {
            throw new OneWriteError(
              "INVALID_CONFIG",
              `Catalog security probe failed: Protected action "${probe.actionName}" did not reject anonymous actor with FORBIDDEN.`
            );
          }
          if (ow.seq !== seqBefore || leakedPackets !== packetsBefore) {
            throw new OneWriteError(
              "INVALID_CONFIG",
              `Catalog security probe failed: Rejected action "${probe.actionName}" mutated seq or leaked stream packet.`
            );
          }
          executedProbes += 1;
        }

        // 2. Rollback zero-leak probe when failingInput + authorizedActor are provided
        if (probe.failingInput !== undefined && probe.authorizedActor !== undefined) {
          const seqBefore = ow.seq;
          const packetsBefore = leakedPackets;
          let failed = false;
          try {
            await boundFn(probe.failingInput, {
              actor: probe.authorizedActor as TEnv["actor"],
              operationKey: "catalog-probe-rollback",
            });
          } catch {
            failed = true;
          }
          if (!failed || ow.seq !== seqBefore || leakedPackets !== packetsBefore) {
            throw new OneWriteError(
              "INVALID_CONFIG",
              `Catalog rollback probe failed: Action "${probe.actionName}" with failingInput either succeeded unexpectedly or leaked seq/packets.`
            );
          }
          executedProbes += 1;
        }
      }
    } finally {
      unsubscribe();
    }
  }

  return {
    verifiedActions,
    publicActions,
    protectedActions,
    executedProbes,
  };
}
