import { describe, test } from "vitest";
import {
  buildFieldCompositeKey,
  createReconcilerStore,
  type FieldRegistrationOptions,
} from "../dist/index.js";

const CELL_COUNT = 5_000;
const noop = (): void => {};
const makeKey = buildFieldCompositeKey;
const makeStore = createReconcilerStore;

describe("@onewrite/reconciler 5,000-cell flyweight mount & row patch coalescing", () => {
  test("flyweight grid mount and row patch coalescing", async ({ bench }) => {
    await bench("mount + read snapshot + unmount 5,000 clean grid cells", () => {
      const store = makeStore();
      const unsubs: Array<() => void> = new Array(CELL_COUNT);
      for (let i = 0; i < CELL_COUNT; i++) {
        const key = makeKey(`row:${String(i >> 2)}`, `col_${String(i & 3)}`);
        unsubs[i] = store.subscribeField(key, noop);
        store.getFieldSnapshot(key);
      }
      for (let i = 0; i < CELL_COUNT; i++) {
        unsubs[i]!();
      }
    }).run();

    await bench("4-column row edit coalesced into 1 atomic onSaveEntityPatch", async () => {
      const store = makeStore({
        onSaveEntityPatch: async (params) => ({ newVersion: params.expectedVersion + 1 }),
      });
      const cols: FieldRegistrationOptions<string>[] = ["c0", "c1", "c2", "c3"].map((fieldName) => ({
        entityKey: "row:1",
        fieldName,
        serverValue: "init",
        serverVersion: 1,
        onSave: async (p) => ({ newVersion: p.expectedVersion + 1 }),
      }));
      for (const col of cols) {
        store.editField(col, "updated");
      }
      await Promise.all(cols.map((col) => store.flushField(col)));
    }).run();
  });
});
