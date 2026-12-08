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
  /** Eine Abhängigkeit ist abgebrochen oder fehlgeschlagen oder ein offener Blocker im Ticket hat keine Quine-Aufgabe: Planung und Build warten. */
  blocked: boolean;
  /** Worauf die Aufgabe wartet, als lesbarer Text (leer, wenn sie auf nichts wartet) */
  blockedText: string;
  /** Offene externe Blocker (`externalId`s bzw. Nummern aus dem Ticket) */
  externalBlockers: string[];
  /** Noch nicht erledigte Abhängigkeiten, die das Board kennt: Titel und Status */
  waitingFor: { id: string; title: string; status: string }[];
}

/** Zustände, in denen die Aufgabe noch auf ihre Abhängigkeiten wartet (vor dem Start des Laufs). In `planning` wartet die Planung selbst (Nachtrag zu Entscheidung 0020). */
const NOT_STARTED: ReadonlySet<string> = new Set(["new", "triage", "waiting-for-info", "planning", "awaiting-approval", "approved", "queued", "rejected"]);

/** Lesbarer Text zu den externen Blockern: `owner/x#5 (offen)`. */
export function externalBlockerText(blockers: readonly string[]): string {
  return blockers.map((b) => `${b} (offen)`).join(", ");
}

const compare = (a: TaskView, b: TaskView): number => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * Gruppiert Aufgaben in Spalten nach Zustand. Innerhalb einer Spalte steht die wichtigste zuerst (kleinere Zahl = höhere
 * Priorität, bei Gleichstand die ältere). Blockierte Aufgaben (`blockedBy`, Entscheidung 0005, Punkt 7) sind markiert.
 * Leere Spalten bleiben nur, wenn sie zu `keep` gehören; Zustände, die das Board nicht kennt, kommen ans Ende.
 */
export function groupBoard(tasks: readonly TaskView[], options: { keep?: readonly string[] } = {}): BoardColumn[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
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
        const external = NOT_STARTED.has(task.status) ? (task.externalBlockers ?? []) : [];
        const dead = new Set(blockers.map((b) => b.id));
        const waitingFor = NOT_STARTED.has(task.status)
          ? task.dependsOn
              .filter((id) => !dead.has(id))
              .map((id) => byId.get(id))
              .filter((dep): dep is TaskView => dep !== undefined && dep.status !== "done" && dep.status !== "cancelled" && dep.status !== "failed")
              .map((dep) => ({ id: dep.id, title: dep.title, status: dep.status }))
          : [];
        const parts = [
          ...blockers.map((b) => `${b.id.slice(0, 8)} (${statusLabel(b.status)})`),
          ...waitingFor.map((w) => `${w.title} (${statusLabel(w.status)})`),
          ...(external.length > 0 ? [externalBlockerText(external)] : []),
        ];
        return { task, blocked: blockers.length > 0 || external.length > 0, blockedText: parts.join(", "), externalBlockers: external, waitingFor };
      }),
    });
  }
  return columns;
}
