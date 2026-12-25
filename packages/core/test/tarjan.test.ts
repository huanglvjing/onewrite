import { describe, expect, it } from "vitest";
import { OneWriteError } from "../src/errors.ts";
import { detectCyclesAndTopologicalSort } from "../src/tarjan.ts";

describe("Tarjan cycle detection & deterministic lexicographical Kahn sort (#06)", () => {
  it("detects self-loops and multi-node strongly connected cycles", () => {
    const selfEdges = new Map<string, Set<string>>([["r1", new Set(["r1"])]]);
    expect(() => detectCyclesAndTopologicalSort(["r1"], selfEdges, "Test")).toThrowError(
      expect.objectContaining({ code: OneWriteError.Code.CYCLE_DETECTED })
    );

    const cycle3 = new Map<string, Set<string>>([
      ["a", new Set(["b"])],
      ["b", new Set(["c"])],
      ["c", new Set(["a"])],
    ]);
    expect(() => detectCyclesAndTopologicalSort(["a", "b", "c"], cycle3, "Test")).toThrowError(
      expect.objectContaining({ code: "CYCLE_DETECTED" })
    );
  });

  it("produces identical total order regardless of registration array permutation", () => {
    const edges = new Map<string, Set<string>>([
      ["rule:step1", new Set(["rule:step3"])],
      ["rule:step2", new Set(["rule:step3"])],
      ["rule:alpha", new Set()],
      ["rule:step3", new Set()],
    ]);

    const orderA = detectCyclesAndTopologicalSort(
      ["rule:step3", "rule:step2", "rule:step1", "rule:alpha"],
      edges,
      "Test"
    );
    const orderB = detectCyclesAndTopologicalSort(
      ["rule:alpha", "rule:step1", "rule:step2", "rule:step3"],
      edges,
      "Test"
    );

    expect(orderA).toEqual(["rule:alpha", "rule:step1", "rule:step2", "rule:step3"]);
    expect(orderB).toEqual(orderA);

    // Sparse edges map with omitted nodes and external non-registered target
    const sparse = new Map<string, Set<string>>([["a", new Set(["b", "external_ignored"])]]);
    expect(detectCyclesAndTopologicalSort(["b", "a", "c"], sparse, "Sparse")).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});
