import type { TaskStatus } from "@quine/plugin-sdk";
import { ticketNumber } from "./board-card";
import type { TFunction } from "@/i18n/translate";
import { dependencyWarnings, type DependencyWarning } from "./dependency-warning";
import { statusLabel } from "./status";
import type { SettingsView, TaskView } from "./types";

/** Endzustände, die das Board archiviert (der Server entscheidet über `archived`) und deren Spalten `board.maxCards` begrenzt. */
export const CAPPED_STATUSES: readonly string[] = ["done", "failed", "cancelled", "rejected"];

export const DEFAULT_MAX_CARDS = 10;

/** `board.maxCards` je Projekt aus `GET /api/settings`: Projektwert vor globalem Wert vor Standard. */
export function maxCardsOf(settings: Pick<SettingsView, "global" | "projects"> | undefined): (projectId: string) => number {
  const global = settings?.global["board.maxCards"];
  const globalValue = typeof global?.ui === "number" ? global.ui : typeof global?.default === "number" ? global.default : DEFAULT_MAX_CARDS;
  return (projectId) => {
    const own = settings?.projects[projectId]?.["board.maxCards"];
    return typeof own === "number" ? own : globalValue;
  };
}

/** Link „Alle anzeigen“ zum Archiv (`/tasks?status=<status>`), wenn die Spalte gekürzt ist (mehr Aufgaben als gezeigte Karten); sonst nichts. */
export function archiveLink(column: Pick<BoardColumn, "status" | "total" | "tasks">): string | undefined {
  return column.total > column.tasks.length ? `/tasks?status=${encodeURIComponent(column.status)}` : undefined;
}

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
  /** Die gezeigten Karten (in Endzuständen höchstens `board.maxCards`) */
  tasks: BoardTask[];
  /** Alle Aufgaben des Zustands auf dem Board (ohne archivierte), auch die nicht gezeigten */
  total: number;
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
  /** Kurzbezeichnungen der Blocker für die Karte: Ticketnummer (`#80`), sonst die gekürzte ID */
  blockerRefs: string[];
  /** Warnungen zu Abhängigkeiten im Endzustand: „wartet auf #117 – abgebrochen“ (Entscheidung 0028) */
  warnings: DependencyWarning[];
  /** Das Projekt der Aufgabe ist pausiert (`project.paused`): neue Jobs warten */
  paused?: boolean;
  /** Die Aufgabe selbst ist pausiert (`TaskView.paused`), unabhängig von der Projektpause */
  taskPaused?: boolean;
}

/** Zustände, in denen die Aufgabe noch auf ihre Abhängigkeiten wartet (vor dem Start des Laufs). In `planning` wartet die Planung selbst (Nachtrag zu Entscheidung 0020). */
const NOT_STARTED: ReadonlySet<string> = new Set(["new", "triage", "waiting-for-info", "planning", "awaiting-approval", "approved", "queued", "rejected"]);

/** Lesbarer Text zu den externen Blockern: `owner/x#5 (offen)`. */
export function externalBlockerText(t: TFunction, blockers: readonly string[]): string {
  return blockers.map((b) => t("board.externalOpen", { blocker: b })).join(", ");
}

const compare = (a: TaskView, b: TaskView): number => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/** Ticketnummer als Zahl; Aufgaben ohne Ticket (Chat) stehen in beiden Richtungen hinten. */
const ticketValue = (task: TaskView): number | undefined => {
  const n = ticketNumber(task);
  return n === undefined ? undefined : Number(n.slice(1));
};

/** Vergleich für `?sort=`; Gleichstand fällt auf die Standardreihenfolge zurück. */
export function sortCompare(sort: "updatedAt" | "ticket" | "title", dir: "asc" | "desc"): (a: TaskView, b: TaskView) => number {
  const sign = dir === "asc" ? 1 : -1;
  return (a, b) => {
    let by = 0;
    if (sort === "updatedAt") by = sign * a.updatedAt.localeCompare(b.updatedAt);
    else if (sort === "title") by = sign * a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
    else {
      const x = ticketValue(a);
      const y = ticketValue(b);
      if (x === undefined && y === undefined) by = 0;
      else if (x === undefined) by = 1;
      else if (y === undefined) by = -1;
      else by = sign * (x - y);
    }
    return by || compare(a, b);
  };
}

/**
 * Gruppiert Aufgaben in Spalten nach Zustand. Innerhalb einer Spalte steht die wichtigste zuerst (kleinere Zahl = höhere
 * Priorität, bei Gleichstand die ältere). Blockierte Aufgaben (`blockedBy`, Entscheidung 0005, Punkt 7) sind markiert.
 * Archivierte Aufgaben (`archived`) fehlen. In den Endzuständen zeigt die Spalte je Projekt höchstens `maxCards` Karten
 * (Wert des Projekts der Aufgabe); `total` zählt alle. `include` (Aufgaben-IDs) bestimmt, welche Aufgaben als Karten erscheinen;
 * Abhängigkeiten (`waitingFor`, `blockerRefs`) werden trotzdem in allen übergebenen Aufgaben nachgeschlagen. Leere Spalten bleiben nur, wenn sie zu `keep` gehören; Zustände, die das Board nicht kennt, kommen ans Ende.
 */
export function groupBoard(
  tasks: readonly TaskView[],
  options: { t?: TFunction; keep?: readonly string[]; maxCards?: (projectId: string) => number; include?: ReadonlySet<string>; paused?: (projectId: string) => boolean; sort?: { key: "updatedAt" | "ticket" | "title"; dir: "asc" | "desc" } } = {},
): BoardColumn[] {
  const tr: TFunction = options.t ?? ((key) => key); // ohne Übersetzung (nur Filtern): Bezeichnungen bleiben die Rohwerte
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const keep = new Set(options.keep ?? []);
  const known = new Set<string>(BOARD_ORDER);
  const byStatus = new Map<string, TaskView[]>();
  for (const task of tasks) {
    if (task.archived === true) continue;
    if (options.include && !options.include.has(task.id)) continue;
    const list = byStatus.get(task.status) ?? [];
    list.push(task);
    byStatus.set(task.status, list);
  }
  const order = [...BOARD_ORDER, ...[...byStatus.keys()].filter((s) => !known.has(s)).sort()];
  const columns: BoardColumn[] = [];
  for (const status of order) {
    const all = [...(byStatus.get(status) ?? [])].sort(options.sort ? sortCompare(options.sort.key, options.sort.dir) : compare);
    if (all.length === 0 && !keep.has(status)) continue;
    let list = all;
    if (options.maxCards && CAPPED_STATUSES.includes(status)) {
      const shown = new Map<string, number>();
      list = all.filter((t) => {
        const count = shown.get(t.projectId) ?? 0;
        if (count >= (options.maxCards as (id: string) => number)(t.projectId)) return false;
        shown.set(t.projectId, count + 1);
        return true;
      });
    }
    columns.push({
      status,
      label: statusLabel(status, tr),
      total: all.length,
      tasks: list.map((task) => {
        const blockers = task.blockedBy ?? [];
        const external = NOT_STARTED.has(task.status) ? (task.externalBlockers ?? []) : [];
        const dead = new Set([...blockers.map((b) => b.id), ...(task.ignoredDependencies ?? [])]);
        const waitingFor = NOT_STARTED.has(task.status)
          ? task.dependsOn
              .filter((id) => !dead.has(id))
              .map((id) => byId.get(id))
              .filter((dep): dep is TaskView => dep !== undefined && dep.status !== "done" && dep.status !== "cancelled" && dep.status !== "rejected" && dep.status !== "failed")
              .map((dep) => ({ id: dep.id, title: dep.title, status: dep.status }))
          : [];
        const parts = [
          ...blockers.map((b) => `${b.id.slice(0, 8)} (${statusLabel(b.status, tr)})`),
          ...waitingFor.map((w) => `${w.title} (${statusLabel(w.status, tr)})`),
          ...(external.length > 0 ? [externalBlockerText(tr, external)] : []),
        ];
        const ref = (id: string): string => {
          const dep = byId.get(id);
          return (dep && ticketNumber(dep)) ?? id.slice(0, 8);
        };
        const blockerRefs = [...new Set([...blockers.map((b) => ref(b.id)), ...waitingFor.map((w) => ref(w.id)), ...external.map((e) => (/^\d+$/.test(e) ? `#${e}` : e))])];
        return { task, blocked: blockers.length > 0 || external.length > 0, blockedText: parts.join(", "), externalBlockers: external, waitingFor, blockerRefs, warnings: NOT_STARTED.has(task.status) ? dependencyWarnings(tr, task, byId) : [], ...(options.paused?.(task.projectId) ? { paused: true } : {}), ...(task.paused ? { taskPaused: true } : {}) };
      }),
    });
  }
  return columns;
}
