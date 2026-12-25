import {
  OneWriteProvider,
  useReconcilerSummary,
  useSyncedField,
} from "@onewrite/react";
import type { ReconcilerStore, SaveFieldResult } from "@onewrite/reconciler";
import type { ReactElement } from "react";

export interface GridTaskRow {
  readonly id: string;
  readonly title: string;
  readonly priority: "normal" | "urgent";
  readonly note: string;
  readonly version: number;
}

export class InMemoryTaskBackend {
  private readonly rows: Map<string, GridTaskRow>;

  constructor(initialRows: readonly GridTaskRow[]) {
    this.rows = new Map(initialRows.map((r) => [r.id, r]));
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
    const current = this.rows.get(id);
    if (!current) {
      throw { code: "NOT_FOUND" };
    }
    if (current.version !== expectedVersion) {
      throw {
        code: "REVISION_CONFLICT",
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

  /** 模拟后台 AI Agent 批量将一批任务标为紧急 */
  markUrgentByAiBatch(ids: readonly string[]): readonly GridTaskRow[] {
    for (const id of ids) {
      const current = this.rows.get(id);
      if (current) {
        this.rows.set(id, {
          ...current,
          priority: "urgent",
          version: current.version + 1,
        });
      }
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

function StatusBanner(): ReactElement {
  const summary = useReconcilerSummary("task:");
  const urgentLabel =
    summary.dirtyCount > 0 || summary.inflightCount > 0 ? "saving-or-dirty" : "all-synced";
  return (
    <header data-testid="board-status">
      {urgentLabel}|dirty={summary.dirtyCount}|inflight={summary.inflightCount}|conflict=
      {summary.conflictCount}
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
    <div data-testid={`row-${row.id}`}>
      <span data-testid={`priority-${row.id}`}>{row.priority}</span>
      <input aria-label={`title-${row.id}`} {...titleField.inputProps} />
      <input aria-label={`note-${row.id}`} {...noteField.inputProps} />
    </div>
  );
}

export function VirtualTaskBoard(props: VirtualTaskBoardProps): ReactElement {
  const urgentCount = props.rows.filter((r) => r.priority === "urgent").length;
  return (
    <OneWriteProvider store={props.store}>
      <div>
        <StatusBanner />
        <div data-testid="urgent-badge">紧急任务:{urgentCount}</div>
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
