import type { TaskStatus } from "@quine/plugin-sdk";
import { statusLabel } from "./status";
import type { TaskView } from "./types";

/** Reihenfolge der Spalten des Boards: der Weg einer Aufgabe von links nach rechts, Endzustände zuletzt. */
export const BOARD_ORDER: readonly TaskStatus[] = [
  "new",
  "triage",
  "waiting-for-info",
  "planning",
  "awaiting-approval",
  "approved",
  "queued",
  "running",
  "in-review",
  "rejected",
  "failed",
  "done",
  "cancelled",
];

export interface BoardColumn {
  status: string;
  label: string;
  tasks: BoardTask[];
}

export interface BoardTask {
  task: TaskView;
  /** Eine Abhängigkeit ist abgebrochen oder fehlgeschlagen: Der Build wartet, bis jemand eingreift. */
  blocked: boolean;
  /** Was blockiert, als lesbarer Text (leer, wenn nicht blockiert) */
  blockedText: string;
}

const compare = (a: TaskView, b: TaskView): number => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Gruppiert Aufgaben in Spalten nach Zustand. Innerhalb einer Spalte steht die wichtigste zuerst (kleinere Zahl = höhere
 * Priorität, bei Gleichstand die ältere). Blockierte Aufgaben (`blockedBy`, Entscheidung 0005, Punkt 7) sind markiert.
 * Leere Spalten bleiben nur, wenn sie zu `keep` gehören; Zustände, die das Board nicht kennt, kommen ans Ende.
 */
export function groupBoard(tasks: readonly TaskView[], options: { keep?: readonly string[] } = {}): BoardColumn[] {
  const keep = new Set(options.keep ?? []);
  const known = new Set<string>(BOARD_ORDER);
  const byStatus = new Map<string, TaskView[]>();
  for (const task of tasks) {
    const list = byStatus.get(task.status) ?? [];
    list.push(task);
    byStatus.set(task.status, list);
  }
  const order = [...BOARD_ORDER, ...[...byStatus.keys()].filter((s) => !known.has(s)).sort()];
  const columns: BoardColumn[] = [];
  for (const status of order) {
    const list = [...(byStatus.get(status) ?? [])].sort(compare);
    if (list.length === 0 && !keep.has(status)) continue;
    columns.push({
      status,
      label: statusLabel(status),
      tasks: list.map((task) => {
        const blockers = task.blockedBy ?? [];
        return {
          task,
          blocked: blockers.length > 0,
          blockedText: blockers.map((b) => `${b.id.slice(0, 8)} (${statusLabel(b.status)})`).join(", "),
        };
      }),
    });
  }
  return columns;
}
