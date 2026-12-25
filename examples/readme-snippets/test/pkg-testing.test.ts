import { describe, expect, it } from "vitest";
// --- SNIPPET:PKG_TESTING:START ---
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
import { createSqliteDriver, type SyncSqlDatabase } from "@onewrite/sqlite";
import {
  attachSqliteAuditor,
  createFakeClock,
  verifyActionCatalog,
} from "@onewrite/testing";
import { z } from "zod";

const ItemRes = defineResource("item", {
  serializeKey: (k: string) => k,
});

function createItemMutators(tx: SyncSqlDatabase, journal: FactJournal, _actor: BaseActor) {
  return {
    insertItem: trackMutator(journal, {
      run: (p: { id: string; name: string }) => {
        tx.prepare("INSERT INTO items (id, name) VALUES (?, ?)").run(p.id, p.name);
        return p.id;
      },
      record: ([p]) => ({ kind: "touch", resource: ItemRes, key: p.id, op: "create" }),
    }),
  };
}

type ItemEnv = OneWriteEnv<ReturnType<typeof createItemMutators>, SyncSqlDatabase, BaseActor>;

export async function runTestingPackageDemo() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT NOT NULL)");

  const clock = createFakeClock(1_700_000_000_000);
  const auditor = attachSqliteAuditor(db, {
    tables: {
      items: {
        resource: ItemRes,
        toRowPk: (key: string) => key,
      },
    },
  });

  const actions = {
    "item.create": defineAction<ItemEnv>()({
      access: "authenticated",
      input: z.object({ id: z.string(), name: z.string() }),
      run: (ctx, input) => ctx.mutators.insertItem(input),
    }),
  };

  const ow = createOneWrite({
    driver: createSqliteDriver(db, createItemMutators),
    observer: auditor.observer,
    env: clock,
    actions,
  });

  const catalogReport = await verifyActionCatalog({
    actions,
    instance: ow,
    probes: [
      {
        actionName: "item.create",
        validSampleInput: { id: "probe_1", name: "Probe item" },
      },
    ],
  });

  const receipt = await ow.actions["item.create"](
    { id: "item_1", name: "Verified write" },
    { actor: { id: "u_1", role: "member" } }
  );

  auditor.detach();
  return { catalogReport, receipt };
}
// --- SNIPPET:PKG_TESTING:END ---

describe("@onewrite/testing package README minimal example", () => {
  it("verifies physical TEMP TRIGGER reconciliation and fail-closed action catalog", async () => {
    const { catalogReport, receipt } = await runTestingPackageDemo();
    expect(catalogReport.protectedActions).toEqual(["item.create"]);
    expect(receipt.data).toBe("item_1");
  });
});
