import {
  createOneWrite,
  defineAction,
  defineAtomicRule,
  defineEffectRule,
  defineGuardRule,
  defineResource,
  OneWriteError,
  trackMutator,
  type BaseActor,
  type FactJournal,
  type OneWriteEnv,
  type OneWriteObserver,
  type ReadEnvelope,
  type RuntimeEnvironment,
} from "@onewrite/core";
import {
  createSqliteDriver,
  createSqliteIdempotencyStore,
  type SyncSqlDatabase,
} from "@onewrite/sqlite";
import { z } from "zod";

export interface WorkspaceActor extends BaseActor {
  readonly id: string | null;
  readonly role: "member" | "admin" | "guest";
  readonly scopeId: string;
}

export interface FolderKey {
  readonly tenantId: string;
  readonly folderId: string;
}

export interface DocKey {
  readonly tenantId: string;
  readonly folderId: string;
  readonly docId: string;
}

export interface RedisCacheClient {
  del(keys: readonly string[]): Promise<void>;
}

export function initWorkspaceSchema(db: SyncSqlDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS folders (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      doc_count INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (tenant_id, id)
    );

    CREATE TABLE IF NOT EXISTS docs (
      tenant_id TEXT NOT NULL,
      id TEXT NOT NULL,
      folder_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      version INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (tenant_id, id),
      FOREIGN KEY (tenant_id, folder_id) REFERENCES folders(tenant_id, id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tenant_id TEXT NOT NULL,
      actor_id TEXT,
      action_name TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      op TEXT NOT NULL,
      moved INTEGER NOT NULL,
      detail_json TEXT NOT NULL
    );
  `);
}

export const FolderRes = defineResource("folder", {
  serializeKey: (k: FolderKey) => `${k.tenantId}:${k.folderId}`,
  readVersion: (tx: SyncSqlDatabase, k: FolderKey) => {
    const row = tx
      .prepare("SELECT version FROM folders WHERE tenant_id = ? AND id = ?")
      .get(k.tenantId, k.folderId) as { version: number } | null | undefined;
    return row == null ? undefined : Number(row.version);
  },
});

export const DocRes = defineResource("doc", {
  serializeKey: (k: DocKey) => `${k.tenantId}:${k.docId}`,
  readVersion: (tx: SyncSqlDatabase, k: DocKey) => {
    const row = tx
      .prepare("SELECT version FROM docs WHERE tenant_id = ? AND id = ?")
      .get(k.tenantId, k.docId) as { version: number } | null | undefined;
    return row == null ? undefined : Number(row.version);
  },
  belongsTo: {
    folder: {
      resource: FolderRes,
      mapKey: (k: DocKey): FolderKey => ({ tenantId: k.tenantId, folderId: k.folderId }),
    },
  },
});

export function createWorkspaceMutators(
  tx: SyncSqlDatabase,
  journal: FactJournal,
  actor: WorkspaceActor
) {
  return {
    folders: {
      create: trackMutator(journal, {
        run: (p: { folderId: string; name: string }) => {
          tx.prepare(
            "INSERT INTO folders (tenant_id, id, name, doc_count, version) VALUES (?, ?, ?, 0, 1)"
          ).run(actor.scopeId, p.folderId, p.name);
          return { folderId: p.folderId, version: 1 };
        },
        record: ([p], res) => ({
          kind: "touch",
          resource: FolderRes,
          key: { tenantId: actor.scopeId, folderId: p.folderId },
          op: "create",
          entityVersion: res.version,
        }),
      }),

      recomputeDocCount: trackMutator(journal, {
        run: (folderId: string) => {
          const exists = tx
            .prepare("SELECT 1 as ok FROM folders WHERE tenant_id = ? AND id = ?")
            .get(actor.scopeId, folderId);
          if (exists == null) {
            return { updated: false as const, count: 0 };
          }
          const countRow = tx
            .prepare("SELECT COUNT(*) as cnt FROM docs WHERE tenant_id = ? AND folder_id = ?")
            .get(actor.scopeId, folderId) as { cnt: number | bigint };
          const count = Number(countRow.cnt);
          tx.prepare("UPDATE folders SET doc_count = ? WHERE tenant_id = ? AND id = ?").run(
            count,
            actor.scopeId,
            folderId
          );
          return { updated: true as const, count };
        },
        record: ([folderId], res) =>
          res.updated
            ? {
                kind: "touch",
                resource: FolderRes,
                key: { tenantId: actor.scopeId, folderId },
                op: "update",
                aspects: ["stats"],
              }
            : null,
      }),
    },

    docs: {
      create: trackMutator(journal, {
        run: (p: { docId: string; folderId: string; title: string; content?: string }) => {
          const folder = tx
            .prepare("SELECT id FROM folders WHERE tenant_id = ? AND id = ?")
            .get(actor.scopeId, p.folderId);
          if (folder == null) {
            throw OneWriteError.notFound("folder", p.folderId);
          }
          tx.prepare(
            "INSERT INTO docs (tenant_id, id, folder_id, title, content, version) VALUES (?, ?, ?, ?, ?, 1)"
          ).run(actor.scopeId, p.docId, p.folderId, p.title, p.content ?? "");
          return { docId: p.docId, version: 1 };
        },
        record: ([p], res) => ({
          kind: "touch",
          resource: DocRes,
          key: { tenantId: actor.scopeId, folderId: p.folderId, docId: p.docId },
          op: "create",
          entityVersion: res.version,
          detail: { title: p.title },
        }),
      }),

      move: trackMutator(journal, {
        run: (p: { docId: string; toFolderId: string; expectedVer: number }) => {
          const current = tx
            .prepare("SELECT folder_id, version FROM docs WHERE tenant_id = ? AND id = ?")
            .get(actor.scopeId, p.docId) as
            | { folder_id: string; version: number }
            | null
            | undefined;
          if (current == null) {
            throw OneWriteError.notFound("doc", p.docId);
          }
          if (Number(current.version) !== p.expectedVer) {
            throw OneWriteError.revisionConflict("doc", p.docId, {
              remoteVersion: Number(current.version),
              remoteValue: current.folder_id,
            });
          }
          const destFolder = tx
            .prepare("SELECT id FROM folders WHERE tenant_id = ? AND id = ?")
            .get(actor.scopeId, p.toFolderId);
          if (destFolder == null) {
            throw OneWriteError.notFound("folder", p.toFolderId);
          }
          if (current.folder_id === p.toFolderId) {
            return { changed: false as const, newVersion: Number(current.version) };
          }

          const nextVersion = Number(current.version) + 1;
          const res = tx
            .prepare(
              "UPDATE docs SET folder_id = ?, version = ? WHERE tenant_id = ? AND id = ? AND version = ?"
            )
            .run(p.toFolderId, nextVersion, actor.scopeId, p.docId, p.expectedVer);
          if (Number(res.changes) === 0) {
            throw OneWriteError.revisionConflict("doc", p.docId);
          }
          return {
            changed: true as const,
            fromFolderId: current.folder_id,
            newVersion: nextVersion,
          };
        },
        record: ([p], res) =>
          res.changed
            ? {
                kind: "move",
                resource: DocRes,
                entityVersion: res.newVersion,
                from: { tenantId: actor.scopeId, folderId: res.fromFolderId, docId: p.docId },
                to: { tenantId: actor.scopeId, folderId: p.toFolderId, docId: p.docId },
                detail: { movedFrom: res.fromFolderId, movedTo: p.toFolderId },
              }
            : null,
      }),
    },
  };
}

export type WorkspaceEnv = OneWriteEnv<
  ReturnType<typeof createWorkspaceMutators>,
  SyncSqlDatabase,
  WorkspaceActor
>;

export const tenantScopeGuard = defineGuardRule<WorkspaceEnv>()({
  id: "guard:non-empty-tenant-scope",
  check: ({ actor }) => {
    if (!actor.scopeId || actor.scopeId.trim().length === 0) {
      throw OneWriteError.forbidden("Actor is missing a valid tenant scopeId.");
    }
  },
});

export const deriveFolderDocCountRule = defineAtomicRule<WorkspaceEnv>()({
  id: "atomic:derive-folder-doc-count",
  phase: "derive",
  watch: [DocRes],
  emits: [{ resource: FolderRes, aspects: ["stats"] }],
  run: (ctx, facts) => {
    const affectedFolderIds = new Set<string>();
    for (const entry of facts.entriesOf(DocRes)) {
      if (entry.op !== "create") {
        affectedFolderIds.add(entry.initialKey.folderId);
      }
      if (entry.op !== "delete") {
        affectedFolderIds.add(entry.key.folderId);
      }
    }
    for (const folderId of affectedFolderIds) {
      ctx.mutators.folders.recomputeDocCount(folderId);
    }
  },
});

export const bumpFolderVersionRule = defineAtomicRule<WorkspaceEnv>()({
  id: "atomic:bump-folder-aggregate-version",
  phase: "version",
  watch: [FolderRes],
  ops: ["update"],
  run: (ctx, facts) => {
    for (const entry of facts.entriesOf(FolderRes)) {
      if (entry.op !== "update") continue;
      const k = entry.key;
      ctx.tx
        .prepare("UPDATE folders SET version = version + 1 WHERE tenant_id = ? AND id = ?")
        .run(k.tenantId, k.folderId);
      const row = ctx.tx
        .prepare("SELECT version FROM folders WHERE tenant_id = ? AND id = ?")
        .get(k.tenantId, k.folderId) as { version: number } | null | undefined;
      if (row != null) {
        ctx.recordVersion(FolderRes, k, Number(row.version));
      }
    }
  },
});

export const auditDocRule = defineAtomicRule<WorkspaceEnv>()({
  id: "atomic:audit-doc-changes",
  phase: "audit",
  watch: [DocRes],
  run: (tx, facts, meta) => {
    for (const entry of facts.entriesOf(DocRes)) {
      tx.prepare(
        "INSERT INTO audit_logs (tenant_id, actor_id, action_name, doc_id, op, moved, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run(
        meta.actor.scopeId,
        meta.actor.id,
        meta.actionName,
        entry.key.docId,
        entry.op,
        entry.moved ? 1 : 0,
        JSON.stringify(entry.detail ?? null)
      );
    }
  },
});

export const createFolderAction = defineAction<WorkspaceEnv>()({
  description: "创建工作台文件夹",
  access: { roles: ["member", "admin"] },
  input: z.object({ folderId: z.string().min(1), name: z.string().min(1) }),
  run: (ctx, input) => ctx.mutators.folders.create(input),
});

export const createDocAction = defineAction<WorkspaceEnv>()({
  description: "在指定文件夹下创建文档",
  access: { roles: ["member", "admin"] },
  input: z.object({
    docId: z.string().min(1),
    folderId: z.string().min(1),
    title: z.string().min(1),
    content: z.string().optional(),
  }),
  run: (ctx, input) => ctx.mutators.docs.create(input),
});

export const moveDocAction = defineAction<WorkspaceEnv>()({
  description: "跨文件夹移动文档（自动重算双侧计数、记审计并清理双侧 Redis 缓存）",
  access: { roles: ["member", "admin"] },
  requireOperationKey: true,
  input: z.object({
    docId: z.string().min(1),
    toFolderId: z.string().min(1),
    expectedVer: z.number().int().positive(),
  }),
  run: (ctx, input) => ctx.mutators.docs.move(input),
});

export function createExternalImportAction(
  fetchExternalMarkdown: (url: string, signal: AbortSignal) => Promise<{ title: string; body: string }>
) {
  return defineAction<WorkspaceEnv>()({
    description: "锁外异步拉取外部 Markdown 并钉扎目标文件夹版本防止 TOCTOU",
    access: { roles: ["admin"] },
    input: z.object({
      docId: z.string().min(1),
      folderId: z.string().min(1),
      expectedFolderVersion: z.number().int().positive(),
      sourceUrl: z.string().url(),
    }),
    prepare: async (prepCtx, input) => {
      prepCtx.pin(
        FolderRes,
        { tenantId: prepCtx.actor.scopeId, folderId: input.folderId },
        input.expectedFolderVersion
      );
      return fetchExternalMarkdown(input.sourceUrl, prepCtx.signal);
    },
    run: (ctx, input, prepared) =>
      ctx.mutators.docs.create({
        docId: input.docId,
        folderId: input.folderId,
        title: prepared.title,
        content: prepared.body,
      }),
  });
}

export function buildWorkspaceOneWrite(options: {
  readonly db: SyncSqlDatabase;
  readonly redis: RedisCacheClient;
  readonly onSearchIndexRefresh?: (docKeys: readonly string[]) => void | Promise<void>;
  readonly fetchExternalMarkdown?: (
    url: string,
    signal: AbortSignal
  ) => Promise<{ title: string; body: string }>;
  readonly observer?: OneWriteObserver<SyncSqlDatabase, WorkspaceActor>;
  readonly env?: RuntimeEnvironment;
}) {
  initWorkspaceSchema(options.db);

  const importExternal = createExternalImportAction(
    options.fetchExternalMarkdown ??
      (async (url) => ({ title: `Imported:${url}`, body: "# Imported" }))
  );

  const actions = {
    "folder.create": createFolderAction,
    "doc.create": createDocAction,
    "doc.move": moveDocAction,
    "doc.importExternal": importExternal,
  };

  const instance = createOneWrite({
    driver: createSqliteDriver(options.db, createWorkspaceMutators),
    idempotencyStore: createSqliteIdempotencyStore(options.db),
    guards: [tenantScopeGuard],
    atomicRules: [deriveFolderDocCountRule, bumpFolderVersionRule, auditDocRule],
    effectRules: [
      defineEffectRule<WorkspaceEnv>()({
        id: "effect:purge-folder-redis",
        watch: [FolderRes],
        delivery: { mode: "immediate", onFailure: "throw" },
        retry: { maxRetries: 0 },
        run: async (batch) => {
          const keys = batch
            .affectedKeysOf(FolderRes)
            .map((f) => `cache:${f.tenantId}:folder:${f.folderId}`);
          if (keys.length > 0) {
            await options.redis.del(keys);
          }
        },
      }),
      defineEffectRule<WorkspaceEnv>()({
        id: "effect:refresh-search-index",
        watch: [DocRes],
        delivery: { mode: "coalesced", windowMs: 16 },
        run: async (batch) => {
          if (!options.onSearchIndexRefresh) return;
          const wireKeys = batch.match(DocRes, {
            onExact: (keys) => keys.map((k) => `${k.tenantId}:${k.docId}`),
            onWildcard: (scopes) => scopes.map((s) => `${s}:*`),
          });
          await options.onSearchIndexRefresh(wireKeys);
        },
      }),
    ],
    observer: options.observer,
    env: options.env,
    actions,
  });

  return {
    ow: instance,
    actions,
    readFolderSummary(
      actor: WorkspaceActor,
      folderId: string
    ): ReadEnvelope<{
      readonly folderId: string;
      readonly docCount: number;
      readonly version: number;
      readonly docIds: readonly string[];
    } | null> {
      return instance.readEnvelope(() => {
        const folder = options.db
          .prepare("SELECT id, doc_count, version FROM folders WHERE tenant_id = ? AND id = ?")
          .get(actor.scopeId, folderId) as
          | { id: string; doc_count: number; version: number }
          | null
          | undefined;
        if (folder == null) {
          return null;
        }
        const docs = options.db
          .prepare("SELECT id FROM docs WHERE tenant_id = ? AND folder_id = ? ORDER BY id ASC")
          .all(actor.scopeId, folderId) as Array<{ id: string }>;
        return {
          folderId: folder.id,
          docCount: Number(folder.doc_count),
          version: Number(folder.version),
          docIds: docs.map((d) => d.id),
        };
      });
    },
  };
}
