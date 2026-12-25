import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineResource,
  OneWriteError,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
  type SyncUnitOfWorkDriver,
} from "../src/index.ts";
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

  it("rejects cyclic derive rules at createOneWrite startup and fires same-tier rules in identical order regardless of registration order (#06)", async () => {
    const ResA = defineResource("res_a", { serializeKey: String });
    const ResB = defineResource("res_b", { serializeKey: String });
    const ResC = defineResource("res_c", { serializeKey: String });

    const createMutators = (_tx: null, journal: FactJournal) => ({
      touchA: trackMutator(journal, {
        run: (k: string) => k,
        record: ([k]) => ({ kind: "touch", resource: ResA, key: k, op: "update" }),
      }),
      touchB: trackMutator(journal, {
        run: (k: string) => k,
        record: ([k]) => ({ kind: "touch", resource: ResB, key: k, op: "update" }),
      }),
      touchC: trackMutator(journal, {
        run: (k: string) => k,
        record: ([k]) => ({ kind: "touch", resource: ResC, key: k, op: "update" }),
      }),
    });
    type Env = OneWriteEnv<ReturnType<typeof createMutators>, null, BaseActor>;
    const driver: SyncUnitOfWorkDriver<ReturnType<typeof createMutators>, null, BaseActor> = {
      runTransaction: (fn) => fn(null, (sp) => sp(null)),
      createMutators,
    };

    // 1. True cycle A -> B -> A rejected at createOneWrite startup with CYCLE_DETECTED
    expect(() =>
      createOneWrite({
        driver,
        atomicRules: [
          defineAtomicRule<Env>()({
            id: "d1",
            phase: "derive",
            watch: [ResA],
            emits: [{ resource: ResB }],
            run: ({ mutators }) => void mutators.touchB("1"),
          }),
          defineAtomicRule<Env>()({
            id: "d2",
            phase: "derive",
            watch: [ResB],
            emits: [{ resource: ResA }],
            run: ({ mutators }) => void mutators.touchA("1"),
          }),
        ],
        actions: {},
      })
    ).toThrowError(expect.objectContaining({ code: "CYCLE_DETECTED" }));

    // 2. Two same-tier rules watching ResA execute in identical deterministic order regardless of registration order
    const runWithOrder = async (reverse: boolean): Promise<string[]> => {
      const fired: string[] = [];
      const ruleAlpha = defineAtomicRule<Env>()({
        id: "derive:01-alpha",
        phase: "derive",
        watch: [ResA],
        emits: [{ resource: ResB }],
        run: ({ mutators }) => {
          fired.push("alpha");
          mutators.touchB("1");
        },
      });
      const ruleBeta = defineAtomicRule<Env>()({
        id: "derive:02-beta",
        phase: "derive",
        watch: [ResA],
        emits: [{ resource: ResC }],
        run: ({ mutators }) => {
          fired.push("beta");
          mutators.touchC("1");
        },
      });
      const trigger = defineAction<Env>()({
        access: "public",
        input: z.object({}),
        run: (ctx) => ctx.mutators.touchA("root"),
      });
      const ow = createOneWrite({
        driver,
        atomicRules: reverse ? [ruleBeta, ruleAlpha] : [ruleAlpha, ruleBeta],
        actions: { trigger },
      });
      await ow.actions.trigger({}, { actor: { id: null, role: "guest" } });
      return fired;
    };

    const forwardOrder = await runWithOrder(false);
    const reverseOrder = await runWithOrder(true);
    expect(forwardOrder).toEqual(["alpha", "beta"]);
    expect(reverseOrder).toEqual(forwardOrder);
  });
});
