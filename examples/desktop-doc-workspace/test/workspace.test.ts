import { DatabaseSync } from "node:sqlite";
import { OneWriteError } from "@onewrite/core";
import { attachSqliteAuditor, verifyActionCatalog } from "@onewrite/testing";
import { describe, expect, it } from "vitest";
import {
  buildWorkspaceOneWrite,
  DocRes,
  FolderRes,
  initWorkspaceSchema,
  type WorkspaceActor,
} from "../src/index.ts";

describe("desktop-doc-workspace end-to-end golden example", () => {
  it("runs full multi-tenant doc lifecycle with TEMP TRIGGER physical auditing, derive counts, version bumps, audit logs, Redis repair, prepare pinning, and drain", async () => {
    const db = new DatabaseSync(":memory:");
    initWorkspaceSchema(db);

    const auditor = attachSqliteAuditor(db, {
      tables: {
        folders: {
          resource: FolderRes,
          toRowPk: (k) => JSON.stringify([k.tenantId, k.folderId]),
        },
        docs: {
          resource: DocRes,
          toRowPk: (k) => JSON.stringify([k.tenantId, k.docId]),
          parentFkColumn: "folder_id",
          extractParentFk: (k) => k.folderId,
        },
      },
      ignoreTables: ["audit_logs"],
    });

    const purgedRedisBatches: string[][] = [];
    const searchRefreshBatches: string[][] = [];
    let failRedisNextTime = false;

    const workspace = buildWorkspaceOneWrite({
      db,
      observer: auditor.observer,
      redis: {
        del: async (keys) => {
          if (failRedisNextTime) {
            failRedisNextTime = false;
            throw new Error("Redis ECONNRESET");
          }
          purgedRedisBatches.push([...keys].sort());
        },
      },
      onSearchIndexRefresh: (docKeys) => {
        searchRefreshBatches.push([...docKeys].sort());
      },
    });

    const { ow, actions } = workspace;
    const tenant1Admin: WorkspaceActor = { id: "u_alice", role: "admin", scopeId: "t1" };
    const tenant2Member: WorkspaceActor = { id: "u_mallory", role: "member", scopeId: "t2" };

    // 1. Static & dynamic catalog verification passes 100%
    const catalogReport = await verifyActionCatalog({
      actions,
      instance: ow,
      probes: [
        {
          actionName: "folder.create",
          validSampleInput: { folderId: "probe", name: "Probe" },
        },
      ],
    });
    expect(catalogReport.protectedActions).toHaveLength(4);
    expect(catalogReport.executedProbes).toBe(1);

    // 2. Create two folders fA and fB, plus two documents in fA
    await ow.actions["folder.create"]({ folderId: "fA", name: "Inbox" }, { actor: tenant1Admin });
    await ow.actions["folder.create"]({ folderId: "fB", name: "Archive" }, { actor: tenant1Admin });
    await ow.actions["doc.create"](
      { docId: "d1", folderId: "fA", title: "Architecture Spec" },
      { actor: tenant1Admin }
    );
    await ow.actions["doc.create"](
      { docId: "d2", folderId: "fA", title: "Release Checklist" },
      { actor: tenant1Admin }
    );

    const fABeforeMove = workspace.readFolderSummary(tenant1Admin, "fA");
    expect(fABeforeMove.data).toEqual({
      folderId: "fA",
      docCount: 2,
      version: 3, // v1 created -> v2 on d1 -> v3 on d2
      docIds: ["d1", "d2"],
    });

    // 3. Cross-tenant isolation: tenant t2 cannot move tenant t1's document d1
    await expect(
      ow.actions["doc.move"](
        { docId: "d1", toFolderId: "fB", expectedVer: 1 },
        { actor: tenant2Member, operationKey: "malicious-move" }
      )
    ).rejects.toThrowError(expect.objectContaining({ code: "NOT_FOUND" }));

    // 4. Cross-folder move d1 (fA -> fB) automatically recomputes BOTH folder counts, logs audit, and purges BOTH folder Redis caches!
    purgedRedisBatches.length = 0;
    const moveReceipt = await ow.actions["doc.move"](
      { docId: "d1", toFolderId: "fB", expectedVer: 1 },
      { actor: tenant1Admin, operationKey: "move-d1-op1" }
    );
    expect(moveReceipt.data).toEqual({
      changed: true,
      fromFolderId: "fA",
      newVersion: 2,
    });
    expect(purgedRedisBatches).toEqual([["cache:t1:folder:fA", "cache:t1:folder:fB"]]);

    const fAAfterMove = workspace.readFolderSummary(tenant1Admin, "fA");
    const fBAfterMove = workspace.readFolderSummary(tenant1Admin, "fB");
    expect(fAAfterMove.data?.docCount).toBe(1);
    expect(fBAfterMove.data?.docCount).toBe(1);

    const moveAudit = db
      .prepare("SELECT op, moved, detail_json FROM audit_logs WHERE doc_id = 'd1' AND moved = 1")
      .get() as { op: string; moved: number; detail_json: string };
    expect(moveAudit).toEqual({
      op: "update",
      moved: 1,
      detail_json: JSON.stringify({ movedFrom: "fA", movedTo: "fB" }),
    });

    // 5. Redis transient failure + idempotent retry repairs cache purge without double-writing SQLite!
    purgedRedisBatches.length = 0;
    failRedisNextTime = true;

    let redisErr: unknown;
    try {
      await ow.actions["doc.move"](
        { docId: "d2", toFolderId: "fB", expectedVer: 1 },
        { actor: tenant1Admin, operationKey: "move-d2-repair" }
      );
    } catch (err: unknown) {
      redisErr = err;
    }
    expect(OneWriteError.is(redisErr)).toBe(true);
    expect((redisErr as OneWriteError).code).toBe("EFFECT_EXECUTION_FAILED");
    expect((redisErr as OneWriteError).committed).toBe(true);
    expect(purgedRedisBatches).toHaveLength(0);

    // Client retries with identical operationKey -> 0 extra DB writes, Redis cache purged cleanly!
    const repairedReceipt = await ow.actions["doc.move"](
      { docId: "d2", toFolderId: "fB", expectedVer: 1 },
      { actor: tenant1Admin, operationKey: "move-d2-repair" }
    );
    expect(repairedReceipt.idempotentReplay).toBe(true);
    expect(purgedRedisBatches).toEqual([["cache:t1:folder:fA", "cache:t1:folder:fB"]]);

    // 6. Async prepare + pin() rejects stale folder version on TOCTOU conflict
    await expect(
      ow.actions["doc.importExternal"](
        {
          docId: "d3",
          folderId: "fB",
          expectedFolderVersion: 1, // stale! fB is already at version 3
          sourceUrl: "https://example.com/guide.md",
        },
        { actor: tenant1Admin }
      )
    ).rejects.toThrowError(expect.objectContaining({ code: "REVISION_CONFLICT" }));

    const currentFbVer = workspace.readFolderSummary(tenant1Admin, "fB").data!.version;
    await ow.actions["doc.importExternal"](
      {
        docId: "d3",
        folderId: "fB",
        expectedFolderVersion: currentFbVer,
        sourceUrl: "https://example.com/guide.md",
      },
      { actor: tenant1Admin }
    );
    expect(workspace.readFolderSummary(tenant1Admin, "fB").data?.docCount).toBe(3);

    // 7. Graceful drain flushes coalesced search index refresh tail packet
    await ow.drain();
    expect(searchRefreshBatches.length).toBeGreaterThan(0);

    auditor.detach();
    db.close();
  });
});
