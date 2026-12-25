import {
  OneWriteProvider,
  useReconcilerSummary,
  useSyncedField,
  useUnsavedGuard,
} from "@onewrite/react";
import {
  createReconcilerStore,
  type ReconcilerStore,
  type SaveFieldResult,
} from "@onewrite/reconciler";
import { useEffect, useMemo, useRef, useState, type ReactElement } from "react";

export interface GridTaskRow {
  readonly id: string;
  readonly title: string;
  readonly priority: "normal" | "urgent";
  readonly note: string;
  readonly version: number;
}

export class InMemoryTaskBackend {
  private readonly rows: Map<string, GridTaskRow>;
  private readonly latencyMs: number;

  constructor(initialRows: readonly GridTaskRow[], latencyMs = 0) {
    this.rows = new Map(initialRows.map((r) => [r.id, r]));
    this.latencyMs = latencyMs;
  }

  snapshot(): readonly GridTaskRow[] {
    return [...this.rows.values()];
  }

  async updateField<K extends "title" | "priority" | "note">(
    id: string,
    field: K,
    value: GridTaskRow[K],
    expectedVersion: number
  ): Promise<SaveFieldResult<GridTaskRow[K]>> {
    if (this.latencyMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, this.latencyMs);
      });
    }
    const current = this.rows.get(id);
    if (!current) {
      throw { code: "NOT_FOUND", status: 404 };
    }
    if (current.version !== expectedVersion) {
      throw {
        code: "REVISION_CONFLICT",
        status: 409,
        remoteVersion: current.version,
        remoteValue: current[field],
      };
    }
    const normalized =
      typeof value === "string" ? (value.trim() as GridTaskRow[K]) : value;
    const nextVersion = current.version + 1;
    this.rows.set(id, {
      ...current,
      [field]: normalized,
      version: nextVersion,
    });
    return {
      newVersion: nextVersion,
      savedValue: normalized,
    };
  }

  /** 模拟后台 AI Agent 批量将一批任务标为紧急（修改邻列 priority 并推进实体行版本） */
  markUrgentByAiBatch(ids: readonly string[]): readonly GridTaskRow[] {
    for (const id of ids) {
      const current = this.rows.get(id);
      if (current) {
        const toggled = current.priority === "urgent" ? "normal" : "urgent";
        this.rows.set(id, {
          ...current,
          priority: current.version === 1 ? "urgent" : toggled,
          version: current.version + 1,
        });
      }
    }
    return this.snapshot();
  }

  /** 模拟另一位协作者直接修改同一列（用于演示真同列冲突与一键恢复） */
  mutateColumnRemotely<K extends "title" | "note">(
    id: string,
    field: K,
    remoteValue: string
  ): readonly GridTaskRow[] {
    const current = this.rows.get(id);
    if (current) {
      this.rows.set(id, {
        ...current,
        [field]: remoteValue,
        version: current.version + 1,
      });
    }
    return this.snapshot();
  }
}

export interface VirtualTaskBoardProps {
  readonly store: ReconcilerStore;
  readonly rows: readonly GridTaskRow[];
  readonly backend: InMemoryTaskBackend;
  readonly onSaved: () => void;
}

function StatusBanner({ store }: { readonly store: ReconcilerStore }): ReactElement {
  const summary = useReconcilerSummary("task:");
  const guard = useUnsavedGuard({ prefix: "task:", blockWindowUnload: true });
  const commitCountRef = useRef(0);
  const commitBadgeRef = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    commitCountRef.current += 1;
    if (commitBadgeRef.current) {
      commitBadgeRef.current.textContent = `topBarCommits=${String(commitCountRef.current)}`;
    }
  });

  const urgentLabel =
    summary.dirtyCount > 0 || summary.inflightCount > 0 ? "saving-or-dirty" : "all-synced";
  return (
    <header
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: "12px",
        alignItems: "center",
        padding: "12px 16px",
        background: "#1e293b",
        borderRadius: "8px",
        marginBottom: "12px",
        border: "1px solid #334155",
      }}
    >
      <strong data-testid="board-status" style={{ fontFamily: "monospace", color: "#38bdf8" }}>
        {urgentLabel}|dirty={summary.dirtyCount}|inflight={summary.inflightCount}|conflict=
        {summary.conflictCount}
      </strong>
      <span data-testid="active-machines" style={{ fontFamily: "monospace", color: "#a7f3d0" }}>
        activeMachines={store.activeMachineCount}
      </span>
      <span data-testid="unsaved-guard" style={{ fontFamily: "monospace", color: "#fde68a" }}>
        hasUnsaved={String(guard.hasUnsavedChanges)}
      </span>
      <span
        ref={commitBadgeRef}
        data-testid="topbar-commits"
        style={{ fontFamily: "monospace", color: "#c4b5fd" }}
      >
        topBarCommits=0
      </span>
    </header>
  );
}

function TaskRowView({
  row,
  backend,
  onSaved,
}: {
  readonly row: GridTaskRow;
  readonly backend: InMemoryTaskBackend;
  readonly onSaved: () => void;
}): ReactElement {
  const entityKey = `task:${row.id}`;
  const titleField = useSyncedField<string>({
    entityKey,
    fieldName: "title",
    serverValue: row.title,
    serverVersion: row.version,
    onSave: async (p) => {
      const res = await backend.updateField(row.id, "title", p.value, p.expectedVersion);
      onSaved();
      return res;
    },
  });

  const noteField = useSyncedField<string>({
    entityKey,
    fieldName: "note",
    serverValue: row.note,
    serverVersion: row.version,
    onSave: async (p) => {
      const res = await backend.updateField(row.id, "note", p.value, p.expectedVersion);
      onSaved();
      return res;
    },
  });

  return (
    <div
      data-testid={`row-${row.id}`}
      style={{
        display: "grid",
        gridTemplateColumns: "72px 84px 64px minmax(180px, 1fr) minmax(260px, 2fr)",
        gap: "8px",
        alignItems: "center",
        padding: "6px 10px",
        borderBottom: "1px solid #1e293b",
      }}
    >
      <code style={{ color: "#94a3b8" }}>{row.id}</code>
      <span
        data-testid={`priority-${row.id}`}
        style={{
          padding: "2px 8px",
          borderRadius: "999px",
          fontSize: "12px",
          textAlign: "center",
          background: row.priority === "urgent" ? "#7f1d1d" : "#1e293b",
          color: row.priority === "urgent" ? "#fecaca" : "#cbd5e1",
        }}
      >
        {row.priority}
      </span>
      <code data-testid={`version-${row.id}`} style={{ color: "#64748b", fontSize: "12px" }}>
        v{row.version}
      </code>
      <div>
        <input
          aria-label={`title-${row.id}`}
          {...titleField.inputProps}
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "6px 8px",
            borderRadius: "4px",
            border: titleField.conflict
              ? "1px solid #ef4444"
              : titleField.isDirty
                ? "1px solid #f59e0b"
                : "1px solid #334155",
            background: "#0f172a",
            color: "#f8fafc",
          }}
        />
      </div>
      <div>
        <input
          aria-label={`note-${row.id}`}
          {...noteField.inputProps}
          style={{
            width: "100%",
            boxSizing: "border-box",
            padding: "6px 8px",
            borderRadius: "4px",
            border: noteField.conflict
              ? "1px solid #ef4444"
              : noteField.isDirty
                ? "1px solid #f59e0b"
                : "1px solid #334155",
            background: "#0f172a",
            color: "#f8fafc",
          }}
        />
        {noteField.conflict ? (
          <div
            data-testid={`conflict-bar-${row.id}`}
            style={{ display: "flex", gap: "8px", marginTop: "4px", fontSize: "12px", color: "#fca5a5" }}
          >
            <span>远端冲突值：{noteField.conflict.remoteValue}</span>
            <button
              type="button"
              data-testid={`accept-remote-note-${row.id}`}
              onClick={() => noteField.acceptRemote()}
            >
              采用远端
            </button>
            <button
              type="button"
              data-testid={`force-overwrite-note-${row.id}`}
              onClick={() => {
                void noteField.forceOverwrite();
              }}
            >
              强制覆盖
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function VirtualTaskBoard(props: VirtualTaskBoardProps): ReactElement {
  const urgentCount = props.rows.filter((r) => r.priority === "urgent").length;
  return (
    <OneWriteProvider store={props.store}>
      <div>
        <StatusBanner store={props.store} />
        <div
          data-testid="urgent-badge"
          style={{ marginBottom: "8px", fontWeight: 600, color: "#fca5a5" }}
        >
          紧急任务:{urgentCount}
        </div>
        {props.rows.map((row) => (
          <TaskRowView
            key={row.id}
            row={row}
            backend={props.backend}
            onSaved={props.onSaved}
          />
        ))}
      </div>
    </OneWriteProvider>
  );
}

function createSeedRows(count: number): GridTaskRow[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `t_${String(i + 1)}`,
    title: `任务 ${String(i + 1)}`,
    priority: "normal",
    note: "原始备注",
    version: 1,
  }));
}

/** Stage 0 真实浏览器交互工作台（供 Vite 独立运行验证） */
export function InteractiveStageZeroDemo(): ReactElement {
  const [rowCount, setRowCount] = useState<number>(30);
  const [aiAutoRunning, setAiAutoRunning] = useState<boolean>(false);
  const [saveEvents, setSaveEvents] = useState<number>(0);

  const store = useMemo(
    () =>
      createReconcilerStore({
        config: {
          defaultDebounceMs: 450,
        },
      }),
    []
  );

  const backend = useMemo(() => new InMemoryTaskBackend(createSeedRows(2500), 60), []);
  const [allRows, setAllRows] = useState<readonly GridTaskRow[]>(() => backend.snapshot());

  useEffect(() => {
    if (!aiAutoRunning) {
      return;
    }
    const timer = setInterval(() => {
      const ids = Array.from({ length: 15 }, (_, i) => `t_${String(i + 1)}`);
      setAllRows(backend.markUrgentByAiBatch(ids));
    }, 350);
    return () => {
      clearInterval(timer);
    };
  }, [aiAutoRunning, backend]);

  const visibleRows = useMemo(() => allRows.slice(0, rowCount), [allRows, rowCount]);

  return (
    <main style={{ maxWidth: "1180px", margin: "0 auto", padding: "20px" }}>
      <h1 style={{ fontSize: "20px", margin: "0 0 8px 0" }}>
        OneWrite Stage 0 — 享元草稿调和与同行多列并发验证台
      </h1>
      <p style={{ margin: "0 0 14px 0", color: "#94a3b8", fontSize: "14px" }}>
        验证指标：① 5,000 干净单元格 0 状态机实例；② 同行 Title + Note 连续编辑零假冲突；③ 后台 AI 高频改邻列不抹除拼音/草稿；④ 聚焦态保留尾部空格（失焦自动回正）。
      </p>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", marginBottom: "14px" }}>
        <button
          type="button"
          data-testid="btn-ai-batch"
          onClick={() => {
            const ids = Array.from({ length: 15 }, (_, i) => `t_${String(i + 1)}`);
            setAllRows(backend.markUrgentByAiBatch(ids));
          }}
          style={{ padding: "8px 12px", cursor: "pointer" }}
        >
          AI 批量改前 15 行邻列（升行版本）
        </button>

        <button
          type="button"
          data-testid="btn-ai-auto"
          onClick={() => setAiAutoRunning((v) => !v)}
          style={{ padding: "8px 12px", cursor: "pointer" }}
        >
          {aiAutoRunning ? "停止 AI 后台高频推送" : "开启 AI 后台高频推送 (350ms)"}
        </button>

        <button
          type="button"
          data-testid="btn-remote-conflict"
          onClick={() => {
            setAllRows(backend.mutateColumnRemotely("t_1", "note", "远端他人抢先提交的新备注"));
          }}
          style={{ padding: "8px 12px", cursor: "pointer" }}
        >
          模拟远端改第 1 行备注（真同列冲突）
        </button>

        <button
          type="button"
          data-testid="btn-toggle-5000"
          onClick={() => {
            store.clearScope("task:");
            setRowCount((c) => (c === 2500 ? 30 : 2500));
          }}
          style={{ padding: "8px 12px", cursor: "pointer" }}
        >
          {rowCount === 2500 ? "切回 30 行常规视图" : "挂载 2,500 行 × 2 列 = 5,000 单元格压测"}
        </button>

        <span
          data-testid="mounted-cells"
          style={{ alignSelf: "center", fontFamily: "monospace", color: "#cbd5e1" }}
        >
          mountedCells={visibleRows.length * 2}|saves={saveEvents}
        </span>
      </div>

      <VirtualTaskBoard
        store={store}
        rows={visibleRows}
        backend={backend}
        onSaved={() => {
          setSaveEvents((c) => c + 1);
          setAllRows(backend.snapshot());
        }}
      />
    </main>
  );
}
