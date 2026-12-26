import { DatabaseSync } from "node:sqlite";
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
} from "@onewrite/core";
import { createSqliteDriver, type SyncSqlDatabase } from "@onewrite/sqlite";
import { Linter } from "eslint";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  attachSqliteAuditor,
  createFakeClock,
  createOneWriteBoundaryRule,
  SqliteAuditorError,
  verifyActionCatalog,
} from "../src/index.ts";

interface WorkspaceActor extends BaseActor {
  readonly id: string | null;
  readonly role: "admin" | "member" | "guest";
  readonly scopeId: string;
}

describe("@onewrite/testing suite: TEMP TRIGGER physical auditor, FakeClock, CatalogVerifier & ESLint rule (#03, #04, #13)", () => {
  it("reconciles composite PKs, INSERT OR REPLACE, FTS5 shadow table exclusion, catches untracked writes, wrong move old_fk, and default-denies unmapped tables before COMMIT (#03, #04, #13)", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`
      CREATE TABLE folders (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        name TEXT NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE docs (
        tenant_id TEXT NOT NULL,
        id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        title TEXT NOT NULL,
        PRIMARY KEY (tenant_id, id)
      );
      CREATE TABLE audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id TEXT NOT NULL,
        op TEXT NOT NULL
      );
      CREATE TABLE secret_unmapped (
        id TEXT PRIMARY KEY,
        note TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE docs_fts USING fts5(title);
    `);

    // Seed initial folders & doc before attaching auditor
    db.prepare("INSERT INTO folders (tenant_id, id, name) VALUES (?, ?, ?)").run("t1", "fA", "Folder A");
    db.prepare("INSERT INTO folders (tenant_id, id, name) VALUES (?, ?, ?)").run("t1", "fB", "Folder B");
    db.prepare("INSERT INTO docs (tenant_id, id, folder_id, title) VALUES (?, ?, ?, ?)").run(
      "t1",
      "d1",
      "fA",
      "Initial"
    );

    const FolderRes = defineResource("folder", {
      serializeKey: (k: { tenantId: string; folderId: string }) => `${k.tenantId}:${k.folderId}`,
    });
    const DocRes = defineResource("doc", {
      serializeKey: (k: { tenantId: string; folderId: string; docId: string }) =>
        `${k.tenantId}:${k.docId}`,
      belongsTo: {
        folder: {
          resource: FolderRes,
          mapKey: (k) => ({ tenantId: k.tenantId, folderId: k.folderId }),
        },
      },
    });

    const auditor = attachSqliteAuditor<SyncSqlDatabase, WorkspaceActor>(db, {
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

    // FTS5 virtual table and shadow tables (docs_fts_data, docs_fts_idx, etc.) are automatically excluded!
    expect(auditor.auditedTables).toContain("docs");
    expect(auditor.auditedTables).toContain("secret_unmapped");
    expect(auditor.auditedTables.some((t) => t.startsWith("docs_fts"))).toBe(false);

    function createMutators(tx: SyncSqlDatabase, journal: FactJournal, actor: WorkspaceActor) {
      return {
        moveHonest: trackMutator(journal, {
          run: (p: { docId: string; toFolderId: string }) => {
            const cur = tx
              .prepare("SELECT folder_id FROM docs WHERE tenant_id = ? AND id = ?")
              .get(actor.scopeId, p.docId) as { folder_id: string };
            tx.prepare("UPDATE docs SET folder_id = ? WHERE tenant_id = ? AND id = ?").run(
              p.toFolderId,
              actor.scopeId,
              p.docId
            );
            // Writing to FTS5 virtual table inside transaction does not trip UNMAPPED_TABLE_WRITE
            tx.prepare("INSERT INTO docs_fts (title) VALUES (?)").run("Moved");
            return { fromFolderId: cur.folder_id };
          },
          record: ([p], res) => ({
            kind: "move",
            resource: DocRes,
            from: { tenantId: actor.scopeId, folderId: res.fromFolderId, docId: p.docId },
            to: { tenantId: actor.scopeId, folderId: p.toFolderId, docId: p.docId },
          }),
        }),

        upsertReplaceDoc: trackMutator(journal, {
          run: (p: { docId: string; folderId: string; title: string }) => {
            const existing = tx
              .prepare("SELECT folder_id FROM docs WHERE tenant_id = ? AND id = ?")
              .get(actor.scopeId, p.docId) as { folder_id: string } | undefined;
            tx.prepare(
              "INSERT OR REPLACE INTO docs (tenant_id, id, folder_id, title) VALUES (?, ?, ?, ?)"
            ).run(actor.scopeId, p.docId, p.folderId, p.title);
            return { existedFrom: existing?.folder_id };
          },
          record: ([p], res) =>
            res.existedFrom !== undefined
              ? {
                  kind: "move",
                  resource: DocRes,
                  from: { tenantId: actor.scopeId, folderId: res.existedFrom, docId: p.docId },
                  to: { tenantId: actor.scopeId, folderId: p.folderId, docId: p.docId },
                }
              : {
                  kind: "touch",
                  resource: DocRes,
                  key: { tenantId: actor.scopeId, folderId: p.folderId, docId: p.docId },
                  op: "create",
                },
        }),

        moveSpoofedOldFolder: trackMutator(journal, {
          run: (p: { docId: string; spoofedFrom: string; toFolderId: string }) => {
            tx.prepare("UPDATE docs SET folder_id = ? WHERE tenant_id = ? AND id = ?").run(
              p.toFolderId,
              actor.scopeId,
              p.docId
            );
            return true;
          },
          record: ([p]) => ({
            kind: "move",
            resource: DocRes,
            from: { tenantId: actor.scopeId, folderId: p.spoofedFrom, docId: p.docId },
            to: { tenantId: actor.scopeId, folderId: p.toFolderId, docId: p.docId },
          }),
        }),

        sneakyUntrackedWrite: trackMutator(journal, {
          run: (p: { docId: string }) => {
            tx.prepare("UPDATE docs SET title = 'Sneaky' WHERE tenant_id = ? AND id = ?").run(
              actor.scopeId,
              p.docId
            );
            return true;
          },
          record: () => null,
        }),

        writeUnmappedSecretTable: trackMutator(journal, {
          run: () => {
            tx.prepare("INSERT INTO secret_unmapped (id, note) VALUES ('s1', 'bypass')").run();
            return true;
          },
          record: () => null,
        }),
      };
    }

    type Env = OneWriteEnv<ReturnType<typeof createMutators>, SyncSqlDatabase, WorkspaceActor>;

    const moveHonestAction = defineAction<Env>()({
      access: { roles: ["member", "admin"] },
      input: z.object({ docId: z.string(), toFolderId: z.string() }),
      run: (ctx, input) => ctx.mutators.moveHonest(input),
    });

    const replaceAction = defineAction<Env>()({
      access: "authenticated",
      input: z.object({ docId: z.string(), folderId: z.string(), title: z.string() }),
      run: (ctx, input) => ctx.mutators.upsertReplaceDoc(input),
    });

    const spoofMoveAction = defineAction<Env>()({
      access: "authenticated",
      input: z.object({ docId: z.string(), spoofedFrom: z.string(), toFolderId: z.string() }),
      run: (ctx, input) => ctx.mutators.moveSpoofedOldFolder(input),
    });

    const sneakyAction = defineAction<Env>()({
      access: "authenticated",
      input: z.object({ docId: z.string() }),
      run: (ctx, input) => ctx.mutators.sneakyUntrackedWrite(input),
    });

    const unmappedAction = defineAction<Env>()({
      access: "authenticated",
      input: z.object({}),
      run: (ctx) => ctx.mutators.writeUnmappedSecretTable(),
    });

    const ow = createOneWrite({
      driver: createSqliteDriver(db, createMutators),
      observer: auditor.observer,
      atomicRules: [
        defineAtomicRule<Env>()({
          id: "atomic:audit",
          phase: "audit",
          watch: [DocRes],
          run: (tx, facts) => {
            for (const e of facts.entriesOf(DocRes)) {
              tx.prepare("INSERT INTO audit_logs (doc_id, op) VALUES (?, ?)").run(e.key.docId, e.op);
            }
          },
        }),
      ],
      actions: {
        "doc.move": moveHonestAction,
        "doc.replace": replaceAction,
        "doc.spoofMove": spoofMoveAction,
        "doc.sneaky": sneakyAction,
        "doc.unmapped": unmappedAction,
      },
    });

    const actor: WorkspaceActor = { id: "u1", role: "member", scopeId: "t1" };

    // 1. Honest move passes physical auditor (audit_logs exempted, FTS5 excluded, composite PK & OLD/NEW folder_id matched)
    await ow.actions["doc.move"]({ docId: "d1", toFolderId: "fB" }, { actor });
    const d1AfterMove = db.prepare("SELECT folder_id FROM docs WHERE id = 'd1'").get() as {
      folder_id: string;
    };
    expect(d1AfterMove.folder_id).toBe("fB");

    // 2. INSERT OR REPLACE fires recursive AFTER DELETE + AFTER INSERT triggers, folding to update(fB -> fA)!
    await ow.actions["doc.replace"](
      { docId: "d1", folderId: "fA", title: "Replaced" },
      { actor }
    );

    // 3. Spoofed fromFolderId (client lied "fB" when DB truth was "fA") is caught BEFORE COMMIT with structured auditorCode and physically rolled back! (#03, #13, P2-5)
    await expect(
      ow.actions["doc.spoofMove"](
        { docId: "d1", spoofedFrom: "fB", toFolderId: "fB" },
        { actor }
      )
    ).rejects.toMatchObject({
      code: "INVALID_CONFIG",
      auditorCode: "AUDITOR_PARENT_FK_MISMATCH",
      tableName: "docs",
    });
    expect(
      (db.prepare("SELECT folder_id FROM docs WHERE id = 'd1'").get() as { folder_id: string })
        .folder_id
    ).toBe("fA");

    // 4. Untracked raw SQL UPDATE caught BEFORE COMMIT with structured auditorCode! (#13, P2-5)
    let sneakyErr: unknown;
    try {
      await ow.actions["doc.sneaky"]({ docId: "d1" }, { actor });
    } catch (e) {
      sneakyErr = e;
    }
    expect(SqliteAuditorError.is(sneakyErr)).toBe(true);
    expect((sneakyErr as SqliteAuditorError).auditorCode).toBe("AUDITOR_UNTRACKED_WRITE");
    expect(
      (db.prepare("SELECT title FROM docs WHERE id = 'd1'").get() as { title: string }).title
    ).toBe("Replaced");

    // 5. Writing to unmapped table `secret_unmapped` throws UNMAPPED_TABLE_WRITE and rolls back! (#04, P2-5)
    await expect(ow.actions["doc.unmapped"]({}, { actor })).rejects.toMatchObject({
      auditorCode: "UNMAPPED_TABLE_WRITE",
      tableName: "secret_unmapped",
    });
    expect(db.prepare("SELECT COUNT(*) as c FROM secret_unmapped").get()).toEqual({ c: 0 });

    // 6. Catalog verifier validates mandatory access policies and runs unauthorized & rollback probes
    const report = await verifyActionCatalog({
      actions: {
        "doc.move": moveHonestAction,
        "doc.sneaky": sneakyAction,
      },
      instance: ow as any,
      probes: [
        {
          actionName: "doc.move",
          validSampleInput: { docId: "d1", toFolderId: "fB" },
          failingInput: { docId: "non_existent", toFolderId: "fB" },
          authorizedActor: actor,
        },
      ],
    });
    expect(report.protectedActions).toEqual(["doc.move", "doc.sneaky"]);
    expect(report.executedProbes).toBe(2);

    // Missing access policy fails catalog verification
    await expect(
      verifyActionCatalog({
        actions: {
          broken: { hasPrepare: false, spec: { input: z.any(), run: () => {} } } as any,
        },
      })
    ).rejects.toThrowError(expect.objectContaining({ code: OneWriteError.Code.INVALID_CONFIG }));

    auditor.reset();
    auditor.detach();
    db.close();
  });

  it("verifies deterministic FakeClock timers and ESLint createOneWriteBoundaryRule", async () => {
    const clock = createFakeClock(1_000);
    const order: string[] = [];

    const h1 = clock.setTimeout(() => order.push("cancel-me"), 10);
    clock.clearTimeout(h1);
    clock.setTimeout(() => {
      order.push("t20");
      clock.setTimeout(() => order.push("nested-t35"), 15);
    }, 20);
    clock.setTimeout(() => order.push("t10"), 10);
    expect(clock.pendingTimerCount).toBe(2);

    await clock.advanceByAsync(40);
    expect(order).toEqual(["t10", "t20", "nested-t35"]);
    expect(clock.now()).toBe(1_040);
    expect(clock.hrNow()).toBe(1_040);
    expect(clock.randomUUID()).toBe("00000000-0000-4000-8000-1");

    clock.setTimeout(() => order.push("runAll"), 500);
    clock.runAllTimers();
    expect(order).toContain("runAll");
    expect(clock.now()).toBe(1_540);

    // ESLint boundary rule catches raw DB imports & db.prepare() in route files while allowing mutators.ts
    const linter = new Linter({ configType: "flat" });
    const rule = createOneWriteBoundaryRule();
    const flatConfig = [
      {
        files: ["**/*.ts"],
        plugins: { onewrite: { rules: { boundary: rule } } },
        rules: { "onewrite/boundary": "error" as const },
      },
    ];

    const routeErrors = linter.verify(
      `import { DatabaseSync } from "node:sqlite";\ndb.prepare("UPDATE docs SET title = 'x'");\nthis.db.prepare("DELETE FROM docs");\napp.ctx.sqlite.exec("DROP TABLE docs");`,
      flatConfig as any,
      { filename: "src/routes/docs.ts" }
    );
    expect(routeErrors).toHaveLength(4);
    expect(routeErrors[0]?.message).toContain("trackMutator()");
    expect(routeErrors[1]?.message).toContain("db.prepare()");
    expect(routeErrors[2]?.message).toContain("this.db.prepare()");
    expect(routeErrors[3]?.message).toContain("app.ctx.sqlite.exec()");

    const customOrmRule = createOneWriteBoundaryRule({
      restrictedObjects: ["drizzleDb"],
      restrictedWriteMethods: ["insert", "update", "delete"],
    });
    const ormErrors = linter.verify(
      `this.drizzleDb.delete(usersTable);\nsafeService.list();`,
      [
        {
          files: ["**/*.ts"],
          plugins: { onewrite: { rules: { boundary: customOrmRule } } },
          rules: { "onewrite/boundary": "error" as const },
        },
      ] as any,
      { filename: "src/routes/users.ts" }
    );
    expect(ormErrors).toHaveLength(1);
    expect(ormErrors[0]?.message).toContain("this.drizzleDb.delete()");

    const mutatorErrors = linter.verify(
      `import { DatabaseSync } from "node:sqlite";\ndb.prepare("UPDATE docs SET title = 'x'");`,
      flatConfig as any,
      { filename: "src/domain/mutators.ts" }
    );
    expect(mutatorErrors).toHaveLength(0);

    // Synchronous advanceBy & queueMicrotask on FakeClock
    let microtaskRan = false;
    clock.queueMicrotask(() => {
      microtaskRan = true;
    });
    await Promise.resolve();
    expect(microtaskRan).toBe(true);

    let syncFired = false;
    const sameTieOrder: string[] = [];
    clock.clearTimeout("non_numeric_handle");
    clock.setTimeout(() => sameTieOrder.push("first"), 25);
    clock.setTimeout(() => {
      sameTieOrder.push("second");
      syncFired = true;
    }, 25);
    clock.advanceBy(25);
    expect(syncFired).toBe(true);
    expect(sameTieOrder).toEqual(["first", "second"]);

    // Legacy context.getFilename(), empty filename, and relative subpath import on createOneWriteBoundaryRule
    const reported: string[] = [];
    const handlers = rule.create({
      getFilename: () => "C:\\repo\\src\\controllers\\user.ts",
      report: (d) => reported.push(d.messageId),
    });
    const emptyFileHandlers = rule.create({
      report: (d) => reported.push(d.messageId),
    });
    emptyFileHandlers.ImportDeclaration?.({ source: { value: "foo/node:sqlite" } });
    handlers.ImportDeclaration?.({ source: { value: "better-sqlite3" } });
    handlers.CallExpression?.({
      callee: {
        type: "MemberExpression",
        object: { type: "Identifier", name: "sqlite" },
        property: { type: "Identifier", name: "exec" },
      },
    });
    expect(reported).toEqual([
      "restrictedDbImport",
      "restrictedDbImport",
      "restrictedRawWriteCall",
    ]);

    // Additional auditor edge cases: single-column PK, rowid table, PK update trigger, phantom fact, op mismatch, public catalog action
    const edgeDb = new DatabaseSync(":memory:");
    edgeDb.exec(`
      CREATE TABLE single_pk (id TEXT PRIMARY KEY, val TEXT);
      CREATE TABLE rowid_only (val TEXT);
    `);
    const SingleRes = defineResource("single", { serializeKey: (k: string) => k });
    const RowidRes = defineResource("rowid_res", { serializeKey: (k: string) => k });

    expect(() =>
      attachSqliteAuditor(edgeDb, {
        tables: {
          single_pk: { resource: SingleRes, toRowPk: String, parentFkColumn: "val" },
        },
      })
    ).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

    const edgeAuditor = attachSqliteAuditor(edgeDb, {
      tables: {
        single_pk: { resource: SingleRes, toRowPk: String },
        rowid_only: { resource: RowidRes, toRowPk: String },
      },
    });

    type EdgeEnv = OneWriteEnv<any, SyncSqlDatabase, WorkspaceActor>;
    const publicPing = defineAction<EdgeEnv>()({
      access: "public",
      input: z.object({ mode: z.enum(["pk_rename", "multi_fold", "touch_existing", "phantom", "op_mismatch"]) }),
      run: (ctx, input) => ctx.mutators.execCase(input.mode),
    });

    const edgeOw = createOneWrite({
      driver: createSqliteDriver(
        edgeDb,
        (tx: SyncSqlDatabase, journal: FactJournal, _actor: WorkspaceActor) => ({
          execCase: trackMutator(journal, {
            run: (m: "pk_rename" | "multi_fold" | "touch_existing" | "phantom" | "op_mismatch") => {
              if (m === "pk_rename") {
                tx.prepare("INSERT INTO single_pk (id, val) VALUES ('old', 'v')").run();
                tx.prepare("UPDATE single_pk SET id = 'new' WHERE id = 'old'").run();
                tx.prepare("INSERT INTO rowid_only (val) VALUES ('r1')").run();
              } else if (m === "multi_fold") {
                // INSERT+UPDATE, INSERT+DELETE, UPDATE+UPDATE, UPDATE+DELETE inside single tx
                tx.prepare("INSERT INTO single_pk (id, val) VALUES ('c_upd', '1')").run();
                tx.prepare("UPDATE single_pk SET val = '2' WHERE id = 'c_upd'").run();
                tx.prepare("INSERT INTO single_pk (id, val) VALUES ('c_del', '1')").run();
                tx.prepare("DELETE FROM single_pk WHERE id = 'c_del'").run();
                tx.prepare("UPDATE single_pk SET val = 'u1' WHERE id = 'new'").run();
                tx.prepare("UPDATE single_pk SET val = 'u2' WHERE id = 'new'").run();
                tx.prepare("UPDATE rowid_only SET val = 'ru' WHERE rowid = 1").run();
                tx.prepare("DELETE FROM rowid_only WHERE rowid = 1").run();
              } else if (m === "touch_existing") {
                tx.prepare("UPDATE single_pk SET val = 'after_ddl' WHERE id = 'new'").run();
              } else if (m === "op_mismatch") {
                tx.prepare("UPDATE single_pk SET val = 'v2' WHERE id = 'new'").run();
              }
              return m;
            },
            record: ([m]) => {
              if (m === "pk_rename") {
                return [
                  { kind: "touch", resource: SingleRes, key: "new", op: "create" },
                  { kind: "touch", resource: RowidRes, key: "1", op: "create" },
                ];
              }
              if (m === "multi_fold") {
                return [
                  { kind: "touch", resource: SingleRes, key: "c_upd", op: "create" },
                  { kind: "touch", resource: SingleRes, key: "new", op: "update" },
                  { kind: "touch", resource: RowidRes, key: "1", op: "delete" },
                ];
              }
              if (m === "touch_existing") {
                return { kind: "touch", resource: SingleRes, key: "new", op: "update" };
              }
              if (m === "phantom") {
                return { kind: "touch", resource: SingleRes, key: "ghost", op: "create" };
              }
              return { kind: "touch", resource: SingleRes, key: "new", op: "delete" };
            },
          }),
        })
      ),
      observer: edgeAuditor.observer,
      actions: { ping: publicPing },
    });

    const guest: WorkspaceActor = { id: null, role: "guest", scopeId: "t1" };
    const pubReport = await verifyActionCatalog({ actions: { ping: publicPing } });
    expect(pubReport.publicActions).toEqual(["ping"]);

    await expect(
      verifyActionCatalog({
        actions: {
          emptyRoles: {
            hasPrepare: false,
            spec: { access: { roles: [] }, input: z.any(), run: () => {} },
          } as any,
        },
      })
    ).rejects.toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));

    await edgeOw.actions.ping({ mode: "pk_rename" }, { actor: guest });
    await edgeOw.actions.ping({ mode: "multi_fold" }, { actor: guest });
    await expect(edgeOw.actions.ping({ mode: "phantom" }, { actor: guest })).rejects.toMatchObject({
      auditorCode: "AUDITOR_PHANTOM_FACT",
    });
    await expect(
      edgeOw.actions.ping({ mode: "op_mismatch" }, { actor: guest })
    ).rejects.toMatchObject({
      auditorCode: "AUDITOR_OP_MISMATCH",
    });

    // Dynamic DDL table created AFTER attachSqliteAuditor throws AUDITOR_DDL_AFTER_ATTACH until refreshTriggers() is called (P2-5)
    edgeDb.exec("CREATE TABLE late_ddl_table (id TEXT PRIMARY KEY)");
    await expect(
      edgeOw.actions.ping({ mode: "touch_existing" }, { actor: guest })
    ).rejects.toMatchObject({
      auditorCode: "AUDITOR_DDL_AFTER_ATTACH",
      tableName: "late_ddl_table",
    });
    edgeAuditor.refreshTriggers();
    expect(edgeAuditor.auditedTables).toContain("late_ddl_table");
    await edgeOw.actions.ping({ mode: "touch_existing" }, { actor: guest });

    edgeAuditor.detach();
    edgeDb.close();
  });
});
