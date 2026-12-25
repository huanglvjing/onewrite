import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decodeCommittedBatch,
  encodeCommittedBatch,
  mergeCommittedBatches,
  projectCommittedBatch,
  TransactionJournal,
} from "../src/journal.ts";
import { compileResourceGraph, defineResource } from "../src/resource.ts";
import type { FactRecord } from "../src/types.ts";

interface DocKey {
  readonly tenantId: string;
  readonly folderId: string;
  readonly docId: string;
}

const FolderRes = defineResource("folder", {
  serializeKey: (k: { tenantId: string; folderId: string }) => `${k.tenantId}:${k.folderId}`,
});

const SearchIndexRes = defineResource("search_index", {
  serializeKey: (k: string) => k,
});

const DocRes = defineResource("doc", {
  serializeKey: (k: DocKey) => `${k.tenantId}:${k.docId}`,
  belongsTo: {
    folder: {
      resource: FolderRes,
      mapKey: (k) => ({ tenantId: k.tenantId, folderId: k.folderId }),
    },
  },
  cascadesTo: [SearchIndexRes],
});

const graph = compileResourceGraph([DocRes, FolderRes, SearchIndexRes]);

function k(folderId: string, docId = "d1"): DocKey {
  return { tenantId: "t1", folderId, docId };
}

describe("4x4 Closed (op, initialKey, key) Ledger Algebra & Dual-Layer Batch Projection (#05, #09, #10)", () => {
  it("verifies all valid folding cells including create+move, A->B->C move, move+delete, and delete+create upsert", () => {
    // 1. create(A) + move(A -> B) => create(B), folder A untouched!
    const j1 = new TransactionJournal(100, false, () => {});
    j1.record({ kind: "touch", resource: DocRes, key: k("fA"), op: "create" });
    j1.record({ kind: "move", resource: DocRes, from: k("fA"), to: k("fB") });
    expect(j1.entriesOf(DocRes)).toMatchObject([
      { op: "create", initialKey: k("fB"), key: k("fB"), moved: false },
    ]);
    const b1 = projectCommittedBatch(j1, graph, "e1", 1, 64);
    expect(b1.affectedKeysOf(FolderRes)).toEqual([{ tenantId: "t1", folderId: "fB" }]);

    // 2. create + delete => cancels to empty No-op
    j1.record({ kind: "touch", resource: DocRes, key: k("fB"), op: "delete" });
    expect(j1.isEmpty()).toBe(true);

    // 3. move(A -> B) + move(B -> C) => update(A -> C), transient B NOT invalidated!
    const j2 = new TransactionJournal(100, false, () => {});
    j2.record({ kind: "move", resource: DocRes, from: k("fA"), to: k("fB"), detail: { step: 1 } });
    j2.record({ kind: "move", resource: DocRes, from: k("fB"), to: k("fC"), detail: { step2: true } });
    expect(j2.entriesOf(DocRes)).toMatchObject([
      {
        op: "update",
        initialKey: k("fA"),
        key: k("fC"),
        moved: true,
        detail: { step: 1, step2: true },
      },
    ]);
    const b2 = projectCommittedBatch(j2, graph, "e1", 2, 64);
    expect(b2.affectedKeysOf(FolderRes)).toEqual([
      { tenantId: "t1", folderId: "fA" },
      { tenantId: "t1", folderId: "fC" },
    ]);

    // 4. move(A -> B) + delete(B) => delete(A), only old parent A invalidated!
    const j3 = new TransactionJournal(100, false, () => {});
    j3.record({ kind: "move", resource: DocRes, from: k("fA"), to: k("fB") });
    j3.record({ kind: "touch", resource: DocRes, key: k("fB"), op: "delete" });
    expect(j3.entriesOf(DocRes)).toMatchObject([
      { op: "delete", initialKey: k("fA"), key: k("fA"), moved: false },
    ]);
    const b3 = projectCommittedBatch(j3, graph, "e1", 3, 64);
    expect(b3.affectedKeysOf(FolderRes)).toEqual([{ tenantId: "t1", folderId: "fA" }]);

    // 5. delete(A) + create(B) => update(A -> B) (Upsert / INSERT OR REPLACE)
    const j4 = new TransactionJournal(100, false, () => {});
    j4.record({ kind: "touch", resource: DocRes, key: k("fA"), op: "delete" });
    j4.record({ kind: "touch", resource: DocRes, key: k("fB"), op: "create" });
    expect(j4.entriesOf(DocRes)).toMatchObject([
      { op: "update", initialKey: k("fA"), key: k("fB"), moved: true },
    ]);
  });

  it("throws INVALID_FACT_TRANSITION on all 5 illegal transitions and mismatched move serializeKey (#05)", () => {
    const illegalSequences: FactRecord[][] = [
      // create -> create
      [
        { kind: "touch", resource: DocRes, key: k("fA"), op: "create" },
        { kind: "touch", resource: DocRes, key: k("fA"), op: "create" },
      ],
      // update -> create
      [
        { kind: "touch", resource: DocRes, key: k("fA"), op: "update" },
        { kind: "touch", resource: DocRes, key: k("fA"), op: "create" },
      ],
      // delete -> update
      [
        { kind: "touch", resource: DocRes, key: k("fA"), op: "delete" },
        { kind: "touch", resource: DocRes, key: k("fA"), op: "update" },
      ],
      // delete -> move
      [
        { kind: "touch", resource: DocRes, key: k("fA"), op: "delete" },
        { kind: "move", resource: DocRes, from: k("fA"), to: k("fB") },
      ],
      // delete -> delete
      [
        { kind: "touch", resource: DocRes, key: k("fA"), op: "delete" },
        { kind: "touch", resource: DocRes, key: k("fA"), op: "delete" },
      ],
      // move changing immutable docId
      [{ kind: "move", resource: DocRes, from: k("fA", "d1"), to: k("fB", "d2") }],
    ];

    for (const seq of illegalSequences) {
      const j = new TransactionJournal(100, false, () => {});
      expect(() => {
        for (const f of seq) {
          j.record(f);
        }
      }).toThrowError(expect.objectContaining({ code: "INVALID_FACT_TRANSITION" }));
    }
  });

  it("property-tests random legal & illegal transitions against the 4x4 state model (#05)", () => {
    type Step =
      | { op: "create"; folder: string }
      | { op: "update"; folder: string }
      | { op: "move"; folder: string }
      | { op: "delete" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ op: fc.constant("create" as const), folder: fc.constantFrom("f1", "f2", "f3") }),
      fc.record({ op: fc.constant("update" as const), folder: fc.constantFrom("f1", "f2", "f3") }),
      fc.record({ op: fc.constant("move" as const), folder: fc.constantFrom("f1", "f2", "f3") }),
      fc.constant({ op: "delete" as const })
    );

    fc.assert(
      fc.property(
        fc.constantFrom("f1", "f2", "f3"),
        fc.array(stepArb, { minLength: 1, maxLength: 12 }),
        (seedFolder, steps) => {
          const j = new TransactionJournal(100, false, () => {});

          let state: "none" | "create" | "update" | "delete" = "none";
          let startFolder: string = seedFolder;
          let curFolder: string = seedFolder;

          for (const step of steps) {
            const isIllegal =
              ((state === "create" || state === "update") && step.op === "create") ||
              (state === "delete" && step.op !== "create");

            if (isIllegal) {
              expect(() => {
                if (step.op === "move") {
                  j.record({
                    kind: "move",
                    resource: DocRes,
                    from: k(curFolder),
                    to: k(step.folder),
                  });
                } else if (step.op === "delete") {
                  j.record({ kind: "touch", resource: DocRes, key: k(curFolder), op: "delete" });
                } else {
                  j.record({ kind: "touch", resource: DocRes, key: k(step.folder), op: step.op });
                }
              }).toThrowError(expect.objectContaining({ code: "INVALID_FACT_TRANSITION" }));
              return;
            }

            if (step.op === "create") {
              j.record({ kind: "touch", resource: DocRes, key: k(step.folder), op: "create" });
              if (state === "none") {
                state = "create";
                startFolder = step.folder;
                curFolder = step.folder;
              } else {
                // delete -> create => update(startFolder -> step.folder)
                state = "update";
                curFolder = step.folder;
              }
            } else if (step.op === "update") {
              j.record({ kind: "touch", resource: DocRes, key: k(step.folder), op: "update" });
              if (state === "none") {
                state = "update";
                startFolder = step.folder;
                curFolder = step.folder;
              } else if (state === "create") {
                startFolder = step.folder;
                curFolder = step.folder;
              } else {
                curFolder = step.folder;
              }
            } else if (step.op === "move") {
              const fromFolder = state === "none" ? seedFolder : curFolder;
              j.record({
                kind: "move",
                resource: DocRes,
                from: k(fromFolder),
                to: k(step.folder),
              });
              if (state === "none") {
                state = "update";
                startFolder = fromFolder;
                curFolder = step.folder;
              } else if (state === "create") {
                startFolder = step.folder;
                curFolder = step.folder;
              } else {
                curFolder = step.folder;
              }
            } else {
              const delFolder = state === "none" ? seedFolder : curFolder;
              j.record({ kind: "touch", resource: DocRes, key: k(delFolder), op: "delete" });
              if (state === "create") {
                state = "none";
              } else if (state === "none") {
                state = "delete";
                startFolder = delFolder;
                curFolder = delFolder;
              } else {
                state = "delete";
                curFolder = startFolder;
              }
            }
          }

          const entries = j.entriesOf(DocRes);
          if (state === "none") {
            expect(entries).toHaveLength(0);
          } else {
            expect(entries).toHaveLength(1);
            expect(entries[0]?.op).toBe(state);
            expect(entries[0]?.initialKey.folderId).toBe(startFolder);
            expect(entries[0]?.key.folderId).toBe(curFolder);
          }
        }
      ),
      { numRuns: 200 }
    );
  });

  it("preserves 200 exact keys in ExactFactView while stripping detail & folding >64 into WILDCARD (#09), and enforces maxExactFactsPerTx (#10)", () => {
    const j = new TransactionJournal(500, false, () => {});

    for (let i = 0; i < 200; i++) {
      j.record({
        kind: "touch",
        resource: DocRes,
        key: k("fBulk", `d_${String(i)}`),
        op: "update",
        detail: { secretPayload: "x".repeat(256) },
      });
    }

    expect(j.entriesOf(DocRes)).toHaveLength(200);
    const batch = projectCommittedBatch(j, graph, "ep1", 10, 64);

    // DocRes folded to wildcard under t1:fBulk; FolderRes stays exact with 1 folder; SearchIndexRes cascaded wildcard
    const matchedDoc = batch.match(DocRes, {
      onExact: () => "exact",
      onWildcard: (scopes) => `wildcard:${scopes.join(",")}`,
    });
    expect(matchedDoc).toBe("wildcard:t1:fBulk");
    expect(batch.affectedKeysOf(FolderRes)).toEqual([{ tenantId: "t1", folderId: "fBulk" }]);

    // Encoded wire packet contains zero secretPayload detail and is < 1KB
    const wireJson = JSON.stringify(batch.toWirePacket());
    expect(wireJson).not.toContain("secretPayload");
    expect(wireJson.length).toBeLessThan(1024);

    // Encode & decode batch for idempotency replay preserves structured FolderRes TKey!
    const restored = decodeCommittedBatch(encodeCommittedBatch(batch));
    expect(restored.affectedKeysOf(FolderRes)).toEqual([{ tenantId: "t1", folderId: "fBulk" }]);

    // Merge batches upgrades union > threshold to wildcard, and merges exact + exact <= threshold
    const merged = mergeCommittedBatches(batch, restored);
    expect(merged.fromSeq).toBe(10);

    const jSmallA = new TransactionJournal(100, false, () => {});
    jSmallA.record(null);
    jSmallA.record([
      { kind: "touch", resource: DocRes, key: k("f1", "da"), op: "create" },
      { kind: "touch", resource: DocRes, key: k("f1", "db"), op: "create" },
    ]);
    const jSmallB = new TransactionJournal(100, false, () => {});
    jSmallB.record({ kind: "touch", resource: DocRes, key: k("f1", "dc"), op: "create" });

    const bSmallA = projectCommittedBatch(jSmallA, graph, "ep1", 11, 64);
    const bSmallB = projectCommittedBatch(jSmallB, graph, "ep1", 12, 64);
    const exactMerged = mergeCommittedBatches(bSmallA, bSmallB);
    expect(exactMerged.affectedKeysOf(DocRes)).toHaveLength(3);

    // Union exceeding threshold=2 upgrades exact + exact into wildcard!
    const bTightA = projectCommittedBatch(jSmallA, graph, "ep1", 13, 2);
    const bTightB = projectCommittedBatch(jSmallB, graph, "ep1", 14, 2);
    const upgradedMerged = mergeCommittedBatches(bTightA, bTightB);
    expect(
      upgradedMerged.match(DocRes, { onExact: () => "exact", onWildcard: () => "wildcard" })
    ).toBe("wildcard");
    expect(mergeCommittedBatches(bSmallA, batch).affectedKeysOf(DocRes)).toEqual([]);

    // Eager maxExactFactsPerTx overflow throws immediately on the 51st distinct key (#10)
    const jOverflow = new TransactionJournal(50, false, () => {});
    let executedIterations = 0;
    expect(() => {
      for (let i = 0; i < 1_000; i++) {
        executedIterations += 1;
        jOverflow.record({
          kind: "touch",
          resource: DocRes,
          key: k("f1", `doc_${String(i)}`),
          op: "create",
        });
      }
    }).toThrowError(expect.objectContaining({ code: "EXACT_LEDGER_OVERFLOW" }));
    expect(executedIterations).toBe(51);
  });

  it("restores nested multi-level savepoint Undo-Log across entry updates, version bumps, and bulk summary upgrades (P2-1, P2-2)", () => {
    const j = new TransactionJournal(3, true, () => {});
    // Root frame: seed d0 (v1)
    j.record({
      kind: "touch",
      resource: DocRes,
      key: k("fA", "d0"),
      op: "create",
      entityVersion: 1,
      aspects: ["title"],
    });

    // Empty stack commitSp/rollbackSp are safe no-ops
    j.commitSp();
    expect(j.rollbackSp()).toEqual([]);

    // Outer savepoint SP1: modify d0 -> update, add d1, register rollback
    j.pushSp();
    j.addRb(() => {});
    j.record({
      kind: "move",
      resource: DocRes,
      from: k("fA", "d0"),
      to: k("fB", "d0"),
      entityVersion: 2,
    });
    j.setVer(FolderRes, { tenantId: "t1", folderId: "fA" }, 10);

    // Nested SP_normal_commit: touches existing d0 & creates d1 WITHOUT bulk upgrade, then commits into SP1
    j.pushSp();
    j.record({ kind: "touch", resource: DocRes, key: k("fB", "d0"), op: "update", entityVersion: 3 });
    j.record({ kind: "touch", resource: DocRes, key: k("fA", "d1"), op: "create" });
    j.commitSp();

    // Nested SP_normal_rollback: modifies d1 & creates d_temp WITHOUT bulk upgrade, then rolls back
    j.pushSp();
    j.record({ kind: "touch", resource: DocRes, key: k("fA", "d1"), op: "update" });
    j.record({ kind: "touch", resource: DocRes, key: k("fA", "d_temp"), op: "create" });
    j.setVer(DocRes, k("fA", "d1"), 99);
    j.rollbackSp();
    expect(j.entriesOf(DocRes).map((e) => e.serializedKey)).toEqual(["t1:d0", "t1:d1"]);

    // Inner savepoint SP2: modify existing d0 AND push over maxFacts=3 to trigger bulkSummary upgrade inside SP2, then commit SP2 into SP1!
    j.pushSp();
    j.addRb(() => {});
    j.record({ kind: "touch", resource: DocRes, key: k("fB", "d0"), op: "update" });
    j.record({ kind: "touch", resource: DocRes, key: k("fA", "d2"), op: "create" });
    j.record({ kind: "touch", resource: DocRes, key: k("fA", "d3"), op: "create" }); // Upgrades DocRes to bulkSummary!
    j.record({ kind: "touch", resource: DocRes, key: k("fA", "d4"), op: "update" }); // Hits bulkSummary fast path
    expect(j.isBulkSummary(DocRes)).toBe(true);
    j.commitSp(); // Hoists bulkUpgrades, versions, deltas & rollbacks into SP1

    expect(j.isBulkSummary(DocRes)).toBe(true);

    // Now rollback SP1 -> must completely restore d0 (create at fA, v1), erase d1..d4 & FolderRes version, and clear bulkSummary!
    const rbs = j.rollbackSp();
    expect(rbs).toHaveLength(2);
    expect(j.isBulkSummary(DocRes)).toBe(false);
    expect(j.entriesOf(DocRes)).toMatchObject([
      { serializedKey: "t1:d0", op: "create", key: k("fA", "d0"), entityVersion: 1 },
    ]);
    expect(j.entityVersions).toEqual({ "doc:t1:d0": 1 });
  });
});
