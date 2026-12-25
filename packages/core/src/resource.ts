import { errConfig } from "./errors.ts";
import { detectCyclesAndTopologicalSort } from "./tarjan.ts";
import type { ResourceConfig, ResourceDescriptor } from "./types.ts";

export function defineResource<TName extends string, TKey, TRawTx = any>(
  name: TName,
  config: ResourceConfig<TKey, TRawTx>
): ResourceDescriptor<TName, TKey, TRawTx> {
  if (typeof name !== "string" || name.trim().length === 0) {
    throw errConfig("Resource name must be a non-empty string.");
  }
  if (
    config.coalesceThreshold !== undefined &&
    (!Number.isInteger(config.coalesceThreshold) || config.coalesceThreshold < 1)
  ) {
    throw errConfig(
      `Resource "${name}" coalesceThreshold must be a positive integer.`
    );
  }
  return Object.freeze({
    name,
    config,
  });
}

export interface CompiledResourceGraph {
  readonly byName: ReadonlyMap<string, ResourceDescriptor<string, any, any>>;
  /** 子资源排在父资源与级联下游之前的拓扑序，用于提交后一次遍历完成全部冒泡 */
  readonly propagationOrder: readonly ResourceDescriptor<string, any, any>[];
}

export function compileResourceGraph(
  seeds: readonly ResourceDescriptor<string, any, any>[]
): CompiledResourceGraph {
  const byName: Map<string, ResourceDescriptor<string, any, any>> = new Map();
  const edges: Map<string, Set<string>> = new Map();

  const visit = (res: ResourceDescriptor<string, any, any>): void => {
    const existing = byName.get(res.name);
    if (existing !== undefined) {
      if (existing !== res) {
        throw errConfig(
          `Duplicate resource name "${res.name}" registered with distinct descriptors.`
        );
      }
      return;
    }
    byName.set(res.name, res);
    const out = new Set<string>();
    edges.set(res.name, out);

    if (res.config.belongsTo) {
      for (const edge of Object.values(res.config.belongsTo)) {
        out.add(edge.resource.name);
        visit(edge.resource);
      }
    }
    if (res.config.cascadesTo) {
      for (const target of res.config.cascadesTo) {
        out.add(target.name);
        visit(target);
      }
    }
  };

  for (const seed of seeds) {
    visit(seed);
  }

  const orderedNames = detectCyclesAndTopologicalSort(
    [...byName.keys()],
    edges,
    "ResourceGraph"
  );

  return {
    byName,
    propagationOrder: orderedNames.map((n) => byName.get(n)!),
  };
}
