import { describe, expect, it } from "vitest";
// --- SNIPPET:PKG_RECONCILER:START ---
import {
  buildFieldCompositeKey,
  createReconcilerStore,
  type FieldRegistrationOptions,
} from "@onewrite/reconciler";

export async function runStandaloneReconcilerDemo() {
  const store = createReconcilerStore({
    config: { defaultDebounceMs: 300 },
  });

  let serverVersion = 5;
  const savedLog: Array<{ field: string; value: string; expectedVersion: number }> = [];

  const titleField: FieldRegistrationOptions<string> = {
    entityKey: "row:101",
    fieldName: "title",
    serverValue: "Draft spec",
    serverVersion,
    onSave: async ({ value, expectedVersion }) => {
      savedLog.push({ field: "title", value, expectedVersion });
      serverVersion += 1;
      return { newVersion: serverVersion };
    },
  };

  const noteField: FieldRegistrationOptions<string> = {
    entityKey: "row:101",
    fieldName: "note",
    serverValue: "Pending review",
    serverVersion,
    onSave: async ({ value, expectedVersion }) => {
      savedLog.push({ field: "note", value, expectedVersion });
      serverVersion += 1;
      return { newVersion: serverVersion };
    },
  };

  // Edit two columns on the same row back-to-back while row is at version 5
  store.editField(titleField, "Final v0.1 spec");
  store.editField(noteField, "Reviewed and approved");

  // Flush both columns: EntityCoordinator serializes v5 -> v6 -> v7 without self-conflict
  await Promise.all([store.flushField(titleField), store.flushField(noteField)]);

  const noteKey = buildFieldCompositeKey("row:101", "note");
  return {
    savedLog,
    summary: store.getSummary("row:"),
    noteSnapshot: store.getFieldSnapshot<string>(noteKey),
  };
}
// --- SNIPPET:PKG_RECONCILER:END ---

describe("@onewrite/reconciler package README minimal example", () => {
  it("coordinates multi-field row flushes sequentially without self-conflict", async () => {
    const { savedLog, summary } = await runStandaloneReconcilerDemo();
    expect(savedLog).toEqual([
      { field: "title", value: "Final v0.1 spec", expectedVersion: 5 },
      { field: "note", value: "Reviewed and approved", expectedVersion: 6 },
    ]);
    expect(summary).toEqual({
      dirtyCount: 0,
      inflightCount: 0,
      errorCount: 0,
      conflictCount: 0,
    });
  });
});
