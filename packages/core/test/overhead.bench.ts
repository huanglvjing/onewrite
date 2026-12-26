import { describe, test } from "vitest";
import { z } from "zod";
import {
  createOneWrite,
  defineAction,
  defineResource,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
} from "../dist/index.js";

const BenchRes = defineResource("bench", { serializeKey: (id: string) => id });
const bindMutator = trackMutator;

let counter = 0;
function makeBenchMutators(_tx: null, journal: FactJournal) {
  return {
    inc: bindMutator(journal, {
      run: (_id: string) => {
        counter += 1;
        return counter;
      },
      record: ([id]) => ({
        kind: "touch",
        resource: BenchRes,
        key: id,
        op: "update",
      }),
    }),
  };
}

type BenchEnv = OneWriteEnv<ReturnType<typeof makeBenchMutators>, null, BaseActor>;

const ow = createOneWrite({
  driver: {
    runTransaction: (fn) => fn(null, (sp) => sp(null)),
    createMutators: makeBenchMutators,
  },
  actions: {
    inc: defineAction<BenchEnv>()({
      access: "public",
      input: z.object({ id: z.string() }),
      run: (ctx, input) => ctx.mutators.inc(input.id),
    }),
  },
});

const actor: BaseActor = { id: "u1", role: "member" };

describe("@onewrite/core execution shell overhead", () => {
  test("single controlled write action pipeline", async ({ bench }) => {
    await bench("ow.actions.inc", async () => {
      await ow.actions.inc({ id: "b1" }, { actor });
    }).run();
  });
});
