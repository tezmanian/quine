import { z } from "zod";
import { TASK_STATUSES } from "@quine/core";
import type { Task } from "@quine/plugin-sdk";
import type { TaskView } from "./views.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const date = z.string().regex(DATE, "Datum als JJJJ-MM-TT").refine((s) => !Number.isNaN(Date.parse(`${s}T00:00:00Z`)), "Ungültiges Datum");

export const SORT_KEYS = ["updatedAt", "ticket", "title", "project", "status", "pr", "priority"] as const;

/** Abfrage der Aufgabenliste (`GET /api/tasks`). `limit` oder `offset` schalten die Antwort auf `{ items, total }`. */
export const taskListQuery = z.object({
  projectId: z.string().optional(),
  /** Ein Zustand oder mehrere, durch Komma getrennt (`done,failed`) */
  status: z.string().transform((s) => s.split(",").filter((x) => x !== "")).pipe(z.array(z.enum(TASK_STATUSES)).min(1)).optional(),
  /** Eine Priorität oder mehrere, durch Komma getrennt (`0,1`) */
  priority: z.string().transform((s) => s.split(",").filter((x) => x !== "").map(Number)).pipe(z.array(z.number().int().min(0)).min(1)).optional(),
  archived: z.enum(["true", "false"]).optional(),
  q: z.string().max(200).optional(),
  from: date.optional(),
  to: date.optional(),
  sort: z.enum(SORT_KEYS).optional(),
  dir: z.enum(["asc", "desc"]).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
export type TaskListQuery = z.infer<typeof taskListQuery>;

/** Ticketnummer aus `source.externalId` (`80`, `#80`, `owner/repo#80`); bei Chat-Aufgaben keine. */
export function ticketOf(task: Pick<Task, "source">): string | undefined {
  if (task.source.kind === "chat") return undefined;
  return /(\d+)\s*$/.exec(task.source.externalId ?? "")?.[1];
}

/** Zeitraum als Zeitstempel: `from` ab 00:00 UTC, `to` einschließlich des ganzen Tages (UTC). */
function range(q: Pick<TaskListQuery, "from" | "to">): { from: number; to: number } {
  return { from: q.from ? Date.parse(`${q.from}T00:00:00.000Z`) : -Infinity, to: q.to ? Date.parse(`${q.to}T00:00:00.000Z`) + 86_400_000 - 1 : Infinity };
}

/** `PR 12`, `PR #12`, `pr#12` → 12. */
function prNumber(q: string): number | undefined {
  const m = /^pr\s*#?\s*(\d+)$/i.exec(q.trim());
  return m ? Number(m[1]) : undefined;
}

/** Filter, die ohne Views (Läufe) auskommen: Zustand, Projekt, Priorität, Zeitraum (`updatedAt`) und Titel/Ticket (nicht die PR-Suche). */
export function filterTasks<T extends Task>(tasks: readonly T[], q: TaskListQuery): T[] {
  const { from, to } = range(q);
  const text = q.q?.trim() ?? "";
  const pr = prNumber(text);
  const lower = text.toLowerCase();
  const digits = /^#?(\d+)$/.exec(text)?.[1];
  return tasks.filter((t) => {
    if (q.status && !q.status.includes(t.status)) return false;
    if (q.projectId && t.projectId !== q.projectId) return false;
    if (q.priority && !q.priority.includes(t.priority)) return false;
    const at = Date.parse(t.updatedAt);
    if (at < from || at > to) return false;
    if (text === "" || pr !== undefined) return true; // PR-Suche braucht die Views
    return t.title.toLowerCase().includes(lower) || (digits !== undefined && ticketOf(t) === digits);
  });
}

/** Filter, die den View brauchen: `archived` und die PR-Suche (`PR #n`). */
export function filterViews(views: readonly TaskView[], q: TaskListQuery): TaskView[] {
  const pr = prNumber(q.q ?? "");
  return views.filter((v) => {
    if (q.archived !== undefined && v.archived !== (q.archived === "true")) return false;
    if (pr !== undefined && v.pullRequest?.number !== pr) return false;
    return true;
  });
}

/** Sortierung; Standard: Abschluss (`updatedAt`) absteigend. Gleichstand nach ID, damit Seiten stabil bleiben. */
export function sortViews(views: readonly TaskView[], q: Pick<TaskListQuery, "sort" | "dir">, projectName: (id: string) => string = (id) => id): TaskView[] {
  const key = q.sort ?? "updatedAt";
  const sign = (q.dir ?? (key === "updatedAt" ? "desc" : "asc")) === "desc" ? -1 : 1;
  const value = (v: TaskView): string | number => {
    switch (key) {
      case "ticket": return Number(ticketOf(v) ?? -1);
      case "title": return v.title.toLowerCase();
      case "project": return projectName(v.projectId).toLowerCase();
      case "status": return v.status;
      case "priority": return v.priority;
      case "pr": return v.pullRequest?.number ?? -1;
      default: return Date.parse(v.updatedAt);
    }
  };
  return [...views].sort((a, b) => {
    const x = value(a);
    const y = value(b);
    const c = x < y ? -1 : x > y ? 1 : 0;
    return c !== 0 ? c * sign : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** Zuschnitt; `total` zählt vor dem Zuschnitt. */
export function pageTasks<T>(items: readonly T[], q: Pick<TaskListQuery, "limit" | "offset">): { items: T[]; total: number } {
  const offset = q.offset ?? 0;
  return { items: items.slice(offset, q.limit === undefined ? undefined : offset + q.limit), total: items.length };
}

/** Haben `limit` oder `offset` die Antwort auf Seiten umgestellt? */
export const isPaged = (q: Pick<TaskListQuery, "limit" | "offset">): boolean => q.limit !== undefined || q.offset !== undefined;
