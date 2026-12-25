import { describe, expect, it } from "vitest";
// --- SNIPPET:QUICKSTART_BACKEND:START ---
import { DatabaseSync } from "node:sqlite";
import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineResource,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
} from "@onewrite/core";
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
} from "@onewrite/sqlite";
import { z } from "zod";

interface AppActor extends BaseActor {
  readonly id: string | null;
  readonly role: "member" | "admin";
  readonly scopeId: string;
}

const TaskRes = defineResource("task", {
  serializeKey: (k: { tenantId: string; taskId: string }) => `${k.tenantId}:${k.taskId}`,
});

function createMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: AppActor) {
  return {
    tasks: {
      create: trackMutator(journal, {
        run: (input: { taskId: string; title: string }) => {
          tx.prepare(
            "INSERT INTO tasks (tenant_id, id, title, version) VALUES (?, ?, ?, 1)"
          ).run(actor.scopeId, input.taskId, input.title);
          return { taskId: input.taskId, version: 1 };
        },
        record: ([input], res) => ({
          kind: "touch",
          resource: TaskRes,
          key: { tenantId: actor.scopeId, taskId: input.taskId },
          op: "create",
          entityVersion: res.version,
          detail: { title: input.title },
        }),
      }),
    },
  };
}

type AppEnv = OneWriteEnv<ReturnType<typeof createMutators>, SyncSqlDatabase, AppActor>;

const auditTaskRule = defineAtomicRule<AppEnv>()({
  id: "atomic:audit-task",
  phase: "audit",
  watch: [TaskRes],
  run: (tx, facts, meta) => {
    for (const entry of facts.entriesOf(TaskRes)) {
      tx.prepare(
        "INSERT INTO audit_logs (tenant_id, actor_id, task_id, op) VALUES (?, ?, ?, ?)"
      ).run(meta.actor.scopeId, meta.actor.id, entry.key.taskId, entry.op);
    }
  },
});

const createTask = defineAction<AppEnv>()({
  access: { roles: ["member", "admin"] },
  input: z.object({ taskId: z.string().min(1), title: z.string().min(1) }),
  run: (ctx, input) => ctx.mutators.tasks.create(input),
});

export async function runBackendQuickstart() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE tasks (tenant_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, version INTEGER NOT NULL, PRIMARY KEY (tenant_id, id));
    CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, tenant_id TEXT NOT NULL, actor_id TEXT, task_id TEXT NOT NULL, op TEXT NOT NULL);
  `);

  const invalidatedKeys: string[] = [];

  const ow = createOneWrite({
    driver: createSqliteDriver(db, createMutators),
    idempotencyStore: createSqliteIdempotencyStore(db),
    atomicRules: [auditTaskRule],
    effectRules: [
      defineEffectRule<AppEnv>()({
        id: "effect:purge-task-cache",
        watch: [TaskRes],
        delivery: { mode: "immediate", onFailure: "throw" },
        run: async (batch) => {
          for (const k of batch.affectedKeysOf(TaskRes)) {
            invalidatedKeys.push(`cache:${k.tenantId}:task:${k.taskId}`);
          }
        },
      }),
    ],
    actions: { "task.create": createTask },
  });

  const receipt = await ow.actions["task.create"](
    { taskId: "t_1", title: "Ship v0.1 docs" },
    {
      actor: { id: "u_alice", role: "member", scopeId: "org_1" },
      operationKey: "op_create_t_1",
    }
  );

  return { db, ow, receipt, invalidatedKeys };
}
// --- SNIPPET:QUICKSTART_BACKEND:END ---

describe("README Quick Start B & @onewrite/core minimal example", () => {
  it("runs the backend SQLite pipeline, writes audit logs in-tx, purges cache post-commit, and replays idempotently", async () => {
    const { db, ow, receipt, invalidatedKeys } = await runBackendQuickstart();

    expect(receipt.data).toEqual({ taskId: "t_1", version: 1 });
    expect(receipt.seq).toBe(1);
    expect(receipt.idempotentReplay).toBe(false);
    expect(receipt.entityVersions).toEqual({ "task:org_1:t_1": 1 });
    expect(invalidatedKeys).toEqual(["cache:org_1:task:t_1"]);

    const auditRows = db.prepare("SELECT tenant_id, actor_id, task_id, op FROM audit_logs").all();
    expect(auditRows).toEqual([
      { tenant_id: "org_1", actor_id: "u_alice", task_id: "t_1", op: "create" },
    ]);

    const replay = await ow.actions["task.create"](
      { taskId: "t_1", title: "Ship v0.1 docs" },
      {
        actor: { id: "u_alice", role: "member", scopeId: "org_1" },
        operationKey: "op_create_t_1",
      }
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(replay.seq).toBe(1);
    await ow.drain();
  });
});
