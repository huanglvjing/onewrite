import { describe, expect, it } from "vitest";
// --- SNIPPET:PKG_SQLITE:START ---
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
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
} from "@onewrite/sqlite";
import { z } from "zod";

const NoteRes = defineResource("note", {
  serializeKey: (k: { scopeId: string; id: string }) => `${k.scopeId}:${k.id}`,
});

function createNoteMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: BaseActor) {
  const scopeId = actor.scopeId ?? "default";
  return {
    upsertNote: trackMutator(journal, {
      run: (p: { id: string; body: string }) => {
        tx.prepare(
          "INSERT INTO notes (scope_id, id, body) VALUES (?, ?, ?) ON CONFLICT(scope_id, id) DO UPDATE SET body = excluded.body"
        ).run(scopeId, p.id, p.body);
        return { id: p.id };
      },
      record: ([p]) => ({
        kind: "touch",
        resource: NoteRes,
        key: { scopeId, id: p.id },
        op: "create",
      }),
    }),
  };
}

type NoteEnv = OneWriteEnv<ReturnType<typeof createNoteMutators>, SyncSqlDatabase, BaseActor>;

export async function runSqlitePackageDemo() {
  // Swap DatabaseSync with better-sqlite3's Database or bun:sqlite's Database without changing driver code
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE notes (scope_id TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (scope_id, id))");

  const ow = createOneWrite({
    driver: createSqliteDriver(db, createNoteMutators, {
      busyTimeoutMs: 5_000,
      enforceWalMode: true,
    }),
    idempotencyStore: createSqliteIdempotencyStore(db, {
      tableName: "_onewrite_idempotency",
      expiredCleanupBatchSize: 32,
    }),
    actions: {
      "note.save": defineAction<NoteEnv>()({
        access: "authenticated",
        input: z.object({ id: z.string(), body: z.string() }),
        run: (ctx, input) => ctx.mutators.upsertNote(input),
      }),
    },
  });

  return ow.actions["note.save"](
    { id: "n_1", body: "Hello SQLite" },
    { actor: { id: "u_1", role: "editor", scopeId: "ws_1" }, operationKey: "op_n_1" }
  );
}
// --- SNIPPET:PKG_SQLITE:END ---

describe("@onewrite/sqlite package README minimal example", () => {
  it("executes synchronous SQLite transaction with persistent idempotency", async () => {
    const receipt = await runSqlitePackageDemo();
    expect(receipt.data).toEqual({ id: "n_1" });
    expect(receipt.seq).toBe(1);
  });
});
