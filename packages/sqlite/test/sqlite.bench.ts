import { DatabaseSync } from "node:sqlite";
import {
  createOneWrite,
  defineAction,
  defineResource,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
} from "@onewrite/core";
import { describe, test } from "vitest";
import { z } from "zod";
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
} from "../dist/index.js";

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE bench_tasks (id TEXT PRIMARY KEY, count INTEGER NOT NULL)");
db.prepare("INSERT INTO bench_tasks (id, count) VALUES ('t1', 0)").run();

const TaskRes = defineResource("bench_task", { serializeKey: (id: string) => id });
const incStmt = db.prepare("UPDATE bench_tasks SET count = count + 1 WHERE id = ?");
const bindMutator = trackMutator;

function createMutators(_tx: SyncSqlDatabase, journal: FactJournal) {
  return {
    incTask: bindMutator(journal, {
      run: (id: string) => {
        incStmt.run(id);
        return true;
      },
      record: ([id]) => ({
        kind: "touch",
        resource: TaskRes,
        key: id,
        op: "update",
      }),
    }),
  };
}

type BenchSqliteEnv = OneWriteEnv<ReturnType<typeof createMutators>, SyncSqlDatabase, BaseActor>;

const ow = createOneWrite({
  driver: createSqliteDriver(db, createMutators),
  idempotencyStore: createSqliteIdempotencyStore(db, { expiredCleanupInterval: 32 }),
  actions: {
    inc: defineAction<BenchSqliteEnv>()({
      access: "authenticated",
      input: z.object({ id: z.string() }),
      run: (ctx, input) => ctx.mutators.incTask(input.id),
    }),
  },
});

const actor: BaseActor = { id: "u1", role: "member", scopeId: "bench" };
let opSeq = 0;

describe("@onewrite/sqlite real DatabaseSync transaction + idempotency throughput", () => {
  test("SQLite write action throughput", async ({ bench }) => {
    await bench("SQLite write action (without idempotency key)", async () => {
      await ow.actions.inc({ id: "t1" }, { actor });
    }).run();

    await bench("SQLite write action (with persistent idempotency key)", async () => {
      opSeq += 1;
      await ow.actions.inc({ id: "t1" }, { actor, operationKey: `op_${String(opSeq)}` });
    }).run();
  });
});
