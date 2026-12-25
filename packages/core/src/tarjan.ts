import { errCycle } from "./errors.ts";

export function detectCyclesAndTopologicalSort(
  nodes: readonly string[],
  edges: ReadonlyMap<string, ReadonlySet<string>>,
  graphLabel: string
): readonly string[] {
  const sortedNodes = [...new Set(nodes)].sort();
  const inDegree: Map<string, number> = new Map();

  for (const n of sortedNodes) {
    if (edges.get(n)?.has(n)) {
      throw errCycle(`Self-cycle in ${graphLabel}: ${n} -> ${n}`);
    }
    inDegree.set(n, 0);
  }

  for (const n of sortedNodes) {
    const targets = edges.get(n);
    if (!targets) continue;
    for (const target of targets) {
      const deg = inDegree.get(target);
      if (deg !== undefined) inDegree.set(target, deg + 1);
    }
  }

  const ready: string[] = sortedNodes.filter((n) => inDegree.get(n) === 0);
  const ordered: string[] = [];

  while (ready.length > 0) {
    ready.sort();
    const current = ready.shift()!;
    ordered.push(current);

    const targets = edges.get(current);
    if (!targets) continue;
    for (const target of targets) {
      const deg = inDegree.get(target);
      if (deg === undefined) continue;
      const nextDeg = deg - 1;
      inDegree.set(target, nextDeg);
      if (nextDeg === 0) ready.push(target);
    }
  }

  if (ordered.length !== sortedNodes.length) {
    const remaining = new Set<string>(sortedNodes.filter((n) => (inDegree.get(n) ?? 0) > 0));
    const trace: string[] = [];
    const seen = new Map<string, number>();
    let cur = sortedNodes.find((n) => remaining.has(n))!;
    while (!seen.has(cur)) {
      seen.set(cur, trace.length);
      trace.push(cur);
      cur = [...(edges.get(cur) ?? [])].filter((t) => remaining.has(t)).sort()[0]!;
    }
    throw errCycle(`Cycle in ${graphLabel}: ${[...trace.slice(seen.get(cur)!), cur].join(" -> ")}`);
  }

  return ordered;
}
