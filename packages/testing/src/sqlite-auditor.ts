import {
  OneWriteError,
  type BaseActor,
  type EntityOp,
  type ExactFactEntry,
  type ExactFactView,
  type OneWriteObserver,
  type ResourceDescriptor,
} from "@onewrite/core";

export type SqliteAuditorErrorCode =
  | "UNMAPPED_TABLE_WRITE"
  | "AUDITOR_UNTRACKED_WRITE"
  | "AUDITOR_PHANTOM_FACT"
  | "AUDITOR_OP_MISMATCH"
  | "AUDITOR_PARENT_FK_MISMATCH"
  | "AUDITOR_DDL_AFTER_ATTACH";

export class SqliteAuditorError extends OneWriteError {
  readonly auditorCode: SqliteAuditorErrorCode;
  readonly tableName: string;

  constructor(auditorCode: SqliteAuditorErrorCode, tableName: string, detail: string) {
    super("INVALID_CONFIG", `${auditorCode}: ${detail}`);
    this.name = "SqliteAuditorError";
    this.auditorCode = auditorCode;
    this.tableName = tableName;
  }

  static override is(err: unknown): err is SqliteAuditorError {
    return (
      typeof err === "object" &&
      err !== null &&
      "auditorCode" in err &&
      typeof (err as { auditorCode?: unknown }).auditorCode === "string"
    );
  }
}

export interface AuditableSqlStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

export interface AuditableSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): AuditableSqlStatement;
}

export interface AuditedTableMapping<TKey = any> {
  readonly resource: ResourceDescriptor<string, TKey, any>;
  /** 将结构化 TKey 映射为与数据库主键一致的字符串（单列主键为 String(id)，复合主键为 JSON.stringify([k1, k2])） */
  readonly toRowPk: (key: TKey) => string;
  /** 可选：追踪跨父级移动的外键列名（如 "folder_id"），自动比对触发器捕获的真实 OLD.<col> 与 NEW.<col> */
  readonly parentFkColumn?: string;
  readonly extractParentFk?: (key: TKey) => string;
  readonly filterEntry?: (entry: ExactFactEntry<TKey>) => boolean;
}

export interface SqliteAuditorOptions {
  readonly tables: Readonly<Record<string, AuditedTableMapping<any>>>;
  readonly ignoreTables?: readonly string[];
}

export interface SqliteAuditorHandle<
  TDb extends AuditableSqliteDb = AuditableSqliteDb,
  TActor extends BaseActor = BaseActor,
> {
  readonly observer: OneWriteObserver<TDb, TActor>;
  readonly auditedTables: readonly string[];
  refreshTriggers(): void;
  reset(): void;
  detach(): void;
}

interface MasterTableRow {
  readonly name: string;
  readonly sql: string | null;
}

interface PragmaColumnInfo {
  readonly name: string;
  readonly pk: number | bigint;
}

interface RawAuditLogRow {
  readonly seq: number | bigint;
  readonly tbl: string;
  readonly op: "INSERT" | "UPDATE" | "DELETE";
  readonly pk: string;
  readonly old_fk: string | null;
  readonly new_fk: string | null;
}

interface FoldedPhysicalRow {
  op: EntityOp;
  initialFk: string | null;
  finalFk: string | null;
}

const IDENTIFIER_PATTERN: RegExp = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const VIRTUAL_TABLE_PATTERN: RegExp = /^\s*CREATE\s+VIRTUAL\s+TABLE\b/i;
const AUDIT_TEMP_TABLE = "_onewrite_tx_audit";

function assertSafeIdentifier(label: string, name: string): void {
  if (!IDENTIFIER_PATTERN.test(name)) {
    throw new OneWriteError(
      "INVALID_CONFIG",
      `SqliteAuditor encountered unsafe SQL identifier for ${label}: "${name}".`
    );
  }
}

function extractSinglePragmaFlag(row: unknown): number {
  if (typeof row === "number") return row;
  if (typeof row === "object" && row !== null) {
    const first = Object.values(row as Record<string, unknown>)[0];
    return Number(first);
  }
  return 0;
}

function buildPkSqlExpr(pkCols: readonly string[], prefix: "NEW" | "OLD"): string {
  if (pkCols.length === 0) {
    return `CAST(${prefix}.rowid AS TEXT)`;
  }
  if (pkCols.length === 1) {
    return `CAST(${prefix}."${pkCols[0]!}" AS TEXT)`;
  }
  const args = pkCols.map((col) => `${prefix}."${col}"`).join(", ");
  return `json_array(${args})`;
}

function discoverNonVirtualTables(targetDb: AuditableSqliteDb): readonly string[] {
  const masterRows = targetDb
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'")
    .all() as MasterTableRow[];

  const virtualBases: string[] = [];
  for (const row of masterRows) {
    if (row.sql !== null && VIRTUAL_TABLE_PATTERN.test(row.sql)) {
      virtualBases.push(row.name);
    }
  }

  const result: string[] = [];
  for (const row of masterRows) {
    const tbl = row.name;
    if (tbl.startsWith("sqlite_") || tbl.startsWith("_onewrite_")) {
      continue;
    }
    let isVirtual = false;
    for (const vtab of virtualBases) {
      if (tbl === vtab || tbl.startsWith(`${vtab}_`)) {
        isVirtual = true;
        break;
      }
    }
    if (!isVirtual) {
      result.push(tbl);
    }
  }
  return result;
}

export function attachSqliteAuditor<
  TDb extends AuditableSqliteDb = AuditableSqliteDb,
  TActor extends BaseActor = BaseActor,
>(db: NoInfer<TDb>, options: SqliteAuditorOptions): SqliteAuditorHandle<TDb, TActor> {
  for (const [tableName, mapping] of Object.entries(options.tables)) {
    assertSafeIdentifier("tables key", tableName);
    if (mapping.parentFkColumn !== undefined) {
      assertSafeIdentifier(`${tableName}.parentFkColumn`, mapping.parentFkColumn);
      if (typeof mapping.extractParentFk !== "function") {
        throw new OneWriteError(
          "INVALID_CONFIG",
          `Table "${tableName}" configured parentFkColumn "${mapping.parentFkColumn}" without extractParentFk(key).`
        );
      }
    }
  }

  const ignoreSet = new Set<string>(options.ignoreTables ?? []);
  for (const ignored of ignoreSet) {
    assertSafeIdentifier("ignoreTables item", ignored);
  }

  db.exec("PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON;");
  const fkEnabled = extractSinglePragmaFlag(db.prepare("PRAGMA foreign_keys").get());
  const recEnabled = extractSinglePragmaFlag(db.prepare("PRAGMA recursive_triggers").get());
  if (fkEnabled !== 1 || recEnabled !== 1) {
    throw new OneWriteError(
      "INVALID_CONFIG",
      "SqliteAuditor failed to enable PRAGMA foreign_keys = ON and PRAGMA recursive_triggers = ON."
    );
  }

  db.exec(
    `CREATE TEMP TABLE IF NOT EXISTS ${AUDIT_TEMP_TABLE} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      tbl TEXT NOT NULL,
      op TEXT NOT NULL,
      pk TEXT NOT NULL,
      old_fk TEXT,
      new_fk TEXT
    );
    DELETE FROM ${AUDIT_TEMP_TABLE};`
  );

  const createdTriggerNames: Set<string> = new Set();
  const auditedTableSet: Set<string> = new Set();

  const installTriggersOnCurrentTables = (): void => {
    const currentTables = discoverNonVirtualTables(db);
    for (const tbl of currentTables) {
      if (auditedTableSet.has(tbl)) {
        continue;
      }
      assertSafeIdentifier("sqlite_master table", tbl);
      auditedTableSet.add(tbl);

      const colInfos = db.prepare(`PRAGMA table_info("${tbl}")`).all() as PragmaColumnInfo[];
      const pkCols = colInfos
        .filter((c) => Number(c.pk) > 0)
        .sort((a, b) => Number(a.pk) - Number(b.pk))
        .map((c) => {
          assertSafeIdentifier(`${tbl} column`, c.name);
          return c.name;
        });

      const newPkExpr = buildPkSqlExpr(pkCols, "NEW");
      const oldPkExpr = buildPkSqlExpr(pkCols, "OLD");
      const fkCol = options.tables[tbl]?.parentFkColumn;
      const oldFkExpr = fkCol !== undefined ? `CAST(OLD."${fkCol}" AS TEXT)` : "NULL";
      const newFkExpr = fkCol !== undefined ? `CAST(NEW."${fkCol}" AS TEXT)` : "NULL";

      const insTrig = `_ow_trig_ins_${tbl}`;
      const updSameTrig = `_ow_trig_upd_same_${tbl}`;
      const updPkTrig = `_ow_trig_upd_pk_${tbl}`;
      const delTrig = `_ow_trig_del_${tbl}`;

      db.exec(`
        DROP TRIGGER IF EXISTS "${insTrig}";
        CREATE TEMP TRIGGER "${insTrig}" AFTER INSERT ON "${tbl}"
        BEGIN
          INSERT INTO ${AUDIT_TEMP_TABLE} (tbl, op, pk, old_fk, new_fk)
          VALUES ('${tbl}', 'INSERT', ${newPkExpr}, NULL, ${newFkExpr});
        END;

        DROP TRIGGER IF EXISTS "${updSameTrig}";
        CREATE TEMP TRIGGER "${updSameTrig}" AFTER UPDATE ON "${tbl}"
        WHEN (${oldPkExpr}) = (${newPkExpr})
        BEGIN
          INSERT INTO ${AUDIT_TEMP_TABLE} (tbl, op, pk, old_fk, new_fk)
          VALUES ('${tbl}', 'UPDATE', ${newPkExpr}, ${oldFkExpr}, ${newFkExpr});
        END;

        DROP TRIGGER IF EXISTS "${updPkTrig}";
        CREATE TEMP TRIGGER "${updPkTrig}" AFTER UPDATE ON "${tbl}"
        WHEN (${oldPkExpr}) != (${newPkExpr})
        BEGIN
          INSERT INTO ${AUDIT_TEMP_TABLE} (tbl, op, pk, old_fk, new_fk)
          VALUES ('${tbl}', 'DELETE', ${oldPkExpr}, ${oldFkExpr}, NULL);
          INSERT INTO ${AUDIT_TEMP_TABLE} (tbl, op, pk, old_fk, new_fk)
          VALUES ('${tbl}', 'INSERT', ${newPkExpr}, NULL, ${newFkExpr});
        END;

        DROP TRIGGER IF EXISTS "${delTrig}";
        CREATE TEMP TRIGGER "${delTrig}" AFTER DELETE ON "${tbl}"
        BEGIN
          INSERT INTO ${AUDIT_TEMP_TABLE} (tbl, op, pk, old_fk, new_fk)
          VALUES ('${tbl}', 'DELETE', ${oldPkExpr}, ${oldFkExpr}, NULL);
        END;
      `);

      createdTriggerNames.add(insTrig);
      createdTriggerNames.add(updSameTrig);
      createdTriggerNames.add(updPkTrig);
      createdTriggerNames.add(delTrig);
    }
  };

  installTriggersOnCurrentTables();

  const verifyBeforeCommit = (tx: TDb, exactFacts: ExactFactView): void => {
    // Detect tables dynamically created via DDL AFTER attachSqliteAuditor() without refreshTriggers()
    for (const liveTable of discoverNonVirtualTables(tx)) {
      if (!auditedTableSet.has(liveTable)) {
        throw new SqliteAuditorError(
          "AUDITOR_DDL_AFTER_ATTACH",
          liveTable,
          `Table "${liveTable}" was created after attachSqliteAuditor(). Call auditor.refreshTriggers() after schema DDL.`
        );
      }
    }

    const rawLogs = tx
      .prepare(
        `SELECT seq, tbl, op, pk, old_fk, new_fk FROM ${AUDIT_TEMP_TABLE} ORDER BY seq ASC`
      )
      .all() as RawAuditLogRow[];
    tx.exec(`DELETE FROM ${AUDIT_TEMP_TABLE}`);

    const physicalByTable: Map<string, Map<string, FoldedPhysicalRow>> = new Map();

    for (const log of rawLogs) {
      if (ignoreSet.has(log.tbl)) {
        continue;
      }
      if (options.tables[log.tbl] === undefined) {
        throw new SqliteAuditorError(
          "UNMAPPED_TABLE_WRITE",
          log.tbl,
          `Table "${log.tbl}" was modified without a resource mapping in tables or exemption in ignoreTables.`
        );
      }

      let tblMap = physicalByTable.get(log.tbl);
      if (!tblMap) {
        tblMap = new Map();
        physicalByTable.set(log.tbl, tblMap);
      }

      const prev = tblMap.get(log.pk);
      if (prev === undefined) {
        if (log.op === "INSERT") {
          tblMap.set(log.pk, { op: "create", initialFk: log.new_fk, finalFk: log.new_fk });
        } else if (log.op === "UPDATE") {
          tblMap.set(log.pk, { op: "update", initialFk: log.old_fk, finalFk: log.new_fk });
        } else {
          tblMap.set(log.pk, { op: "delete", initialFk: log.old_fk, finalFk: log.old_fk });
        }
        continue;
      }

      if (prev.op === "create") {
        if (log.op === "DELETE") {
          tblMap.delete(log.pk);
        } else if (log.op === "UPDATE") {
          prev.initialFk = log.new_fk;
          prev.finalFk = log.new_fk;
        }
      } else if (prev.op === "update") {
        if (log.op === "DELETE") {
          prev.op = "delete";
          prev.finalFk = prev.initialFk;
        } else if (log.op === "UPDATE") {
          prev.finalFk = log.new_fk;
        }
      } else if (prev.op === "delete" && log.op === "INSERT") {
        prev.op = "update";
        prev.finalFk = log.new_fk;
      }
    }

    for (const [tableName, mapping] of Object.entries(options.tables)) {
      const physMap = physicalByTable.get(tableName) ?? new Map<string, FoldedPhysicalRow>();
      const rawEntries = exactFacts.entriesOf(mapping.resource);
      const filteredEntries = mapping.filterEntry
        ? rawEntries.filter((e) => mapping.filterEntry!(e))
        : rawEntries;

      const journalMap: Map<string, ExactFactEntry<any>> = new Map();
      for (const entry of filteredEntries) {
        journalMap.set(mapping.toRowPk(entry.key), entry);
      }

      for (const [pk, phys] of physMap) {
        const jEntry = journalMap.get(pk);
        if (jEntry === undefined) {
          throw new SqliteAuditorError(
            "AUDITOR_UNTRACKED_WRITE",
            tableName,
            `Physical SQL ${phys.op} on "${tableName}" (pk=${pk}) was not recorded in FactJournal for resource "${mapping.resource.name}".`
          );
        }
        if (jEntry.op !== phys.op) {
          throw new SqliteAuditorError(
            "AUDITOR_OP_MISMATCH",
            tableName,
            `Table "${tableName}" (pk=${pk}) had physical net op "${phys.op}", but FactJournal recorded "${jEntry.op}".`
          );
        }
        if (mapping.parentFkColumn !== undefined && mapping.extractParentFk !== undefined) {
          const expectedOldFk = mapping.extractParentFk(jEntry.initialKey);
          const expectedNewFk = mapping.extractParentFk(jEntry.key);
          if (phys.initialFk !== expectedOldFk || phys.finalFk !== expectedNewFk) {
            throw new SqliteAuditorError(
              "AUDITOR_PARENT_FK_MISMATCH",
              tableName,
              `Table "${tableName}" (pk=${pk}, col=${mapping.parentFkColumn}) physical transition (${String(phys.initialFk)} -> ${String(phys.finalFk)}) mismatches journal (${expectedOldFk} -> ${expectedNewFk}).`
            );
          }
        }
      }

      for (const [pk, jEntry] of journalMap) {
        if (!physMap.has(pk)) {
          throw new SqliteAuditorError(
            "AUDITOR_PHANTOM_FACT",
            tableName,
            `FactJournal recorded "${jEntry.op}" on resource "${mapping.resource.name}" (pk=${pk}), but no matching physical change occurred on "${tableName}".`
          );
        }
      }
    }
  };

  return {
    get auditedTables(): readonly string[] {
      return [...auditedTableSet];
    },
    observer: {
      onBeforeCommit(tx: TDb, facts: ExactFactView): void {
        verifyBeforeCommit(tx, facts);
      },
    },
    refreshTriggers(): void {
      installTriggersOnCurrentTables();
    },
    reset(): void {
      db.exec(`DELETE FROM ${AUDIT_TEMP_TABLE}`);
    },
    detach(): void {
      for (const trig of createdTriggerNames) {
        db.exec(`DROP TRIGGER IF EXISTS "${trig}"`);
      }
      createdTriggerNames.clear();
      auditedTableSet.clear();
      db.exec(`DROP TABLE IF EXISTS ${AUDIT_TEMP_TABLE}`);
    },
  };
}
