import type { TFunction } from "@/i18n/translate";
import { ticketNumber } from "./board-card";
import { groupBoard } from "./board";
import { PROJECT_PARAM } from "./project-select";
import type { TaskView } from "./types";

export type BoardFilter = "all" | "tickets" | "blocked" | "paused";
/** Filterknöpfe; die Bezeichnung steht unter `board.filter.<wert>`. */
export const FILTERS: readonly { value: BoardFilter }[] = [{ value: "all" }, { value: "tickets" }, { value: "blocked" }, { value: "paused" }];

/** Sortierung der Karten innerhalb einer Spalte; ohne Angabe gilt die Reihenfolge nach Priorität, dann Alter. */
export const BOARD_SORTS = ["updatedAt", "ticket", "title"] as const;
export type BoardSort = (typeof BOARD_SORTS)[number];
export type BoardDir = "asc" | "desc";
/** Richtung, die ohne `?dir=` gilt: zuletzt geändert zuerst, sonst aufsteigend. */
export const defaultDir = (sort: BoardSort): BoardDir => (sort === "updatedAt" ? "desc" : "asc");

export interface BoardQuery {
  q: string;
  filter: BoardFilter;
  /** Nur diese Spalte (Zustand), z. B. von der Leiste „Braucht dich“ */
  status?: string;
  projectId?: string;
  /** Sortierung der Karten; fehlt sie, gilt die Standardreihenfolge (Priorität, Alter) */
  sort?: BoardSort;
  /** Richtung (nur mit `sort` wirksam) */
  dir?: BoardDir;
  /** `?view=none`: die Standardansicht des Benutzers wird übergangen */
  noDefault?: boolean;
}

type Params = { get(name: string): string | null };

/** Liest `?q=`, `?filter=` (unbekannt = alle), `?status=`, `?sort=`/`?dir=` (ungültig = Standard) und `?view=none`; das Projekt kommt über `selectedProjectId`. */
export function parseBoardQuery(params: Params, projectId?: string): BoardQuery {
  const filter = params.get("filter");
  const sort = params.get("sort");
  const dir = params.get("dir");
  const sortKey = (BOARD_SORTS as readonly string[]).includes(sort ?? "") ? (sort as BoardSort) : undefined;
  return {
    q: (params.get("q") ?? "").trim(),
    filter: filter === "tickets" || filter === "blocked" || filter === "paused" ? filter : "all",
    status: params.get("status")?.trim() || undefined,
    projectId,
    ...(sortKey ? { sort: sortKey, dir: dir === "asc" || dir === "desc" ? dir : defaultDir(sortKey) } : {}),
    ...(params.get("view") === "none" ? { noDefault: true } : {}),
  };
}

/** Suche ohne Beachtung der Groß-/Kleinschreibung: Titel, Ticketnummer (`#84`, `84`), PR-Nummer (`PR #12`, `#12`, `12`). */
export function matchesSearch(task: Pick<TaskView, "title" | "source" | "pullRequest">, q: string): boolean {
  const needle = q.trim().toLowerCase();
  if (needle === "") return true;
  if (task.title.toLowerCase().includes(needle)) return true;
  const m = /^(pr)?\s*#?\s*(\d+)$/.exec(needle);
  if (!m) return false;
  const number = m[2];
  const ticket = ticketNumber(task)?.slice(1);
  const pr = task.pullRequest ? String(task.pullRequest.number) : undefined;
  if (m[1]) return pr === number;
  return ticket === number || pr === number;
}

/** Filtert Aufgaben nach Projekt, Spalte, Filterknopf und Suche (archivierte bleiben, die Spalten lassen sie weg). */
export function filterTasks(tasks: readonly TaskView[], query: Partial<BoardQuery>): TaskView[] {
  const blockedIds =
    query.filter === "blocked" ? new Set(groupBoard(tasks).flatMap((c) => c.tasks.filter((t) => t.blocked).map((t) => t.task.id))) : undefined;
  return tasks.filter((t) => {
    if (query.projectId && t.projectId !== query.projectId) return false;
    if (query.status && t.status !== query.status) return false;
    if (query.filter === "tickets" && t.source.kind === "chat") return false;
    if (query.filter === "paused" && t.paused === undefined) return false;
    if (blockedIds && !blockedIds.has(t.id)) return false;
    return matchesSearch(t, query.q ?? "");
  });
}

/** Adresse des Boards mit den gesetzten Parametern; leere und Standardwerte entfallen. */
export function boardHref(query: Partial<BoardQuery>): string {
  const p = new URLSearchParams();
  if (query.projectId) p.set(PROJECT_PARAM, query.projectId);
  if (query.q) p.set("q", query.q);
  if (query.filter && query.filter !== "all") p.set("filter", query.filter);
  if (query.status) p.set("status", query.status);
  if (query.sort) {
    p.set("sort", query.sort);
    if (query.dir && query.dir !== defaultDir(query.sort)) p.set("dir", query.dir);
  }
  if (query.noDefault) p.set("view", "none");
  const s = p.toString();
  return s === "" ? "/board" : `/board?${s}`;
}

/** Link für einen Filterknopf: behält Projekt, Suche und Sortierung, entfernt die Spalte. */
export function filterHref(query: BoardQuery, filter: BoardFilter): string {
  return boardHref({ projectId: query.projectId, q: query.q, filter, ...(query.sort ? { sort: query.sort, ...(query.dir ? { dir: query.dir } : {}) } : {}), ...(query.noDefault ? { noDefault: true } : {}) });
}

/** Link „Filter zurücksetzen“: entfernt q, filter, status und Sortierung, behält das Projekt; `view=none` übergeht die Standardansicht. */
export function resetHref(query: Pick<BoardQuery, "projectId">): string {
  return boardHref({ projectId: query.projectId, noDefault: true });
}

export interface NeedsYouEntry {
  key: "plans" | "reviews" | "disk";
  text: string;
  href: string;
}

/** Leiste „Braucht dich“: Pläne zur Freigabe und Pull Requests zu prüfen; unabhängig von Suche und Filter, ohne archivierte. */
export function needsYou(t: TFunction, tasks: readonly TaskView[], projectId?: string): NeedsYouEntry[] {
  const live = tasks.filter((t) => t.archived !== true && (!projectId || t.projectId === projectId));
  const entry = (key: NeedsYouEntry["key"], status: string, text: (n: number) => string): NeedsYouEntry[] => {
    const list = live.filter((t) => t.status === status);
    if (list.length === 0) return [];
    const first = list[0];
    return [{ key, text: text(list.length), href: list.length === 1 && first ? `/tasks/${first.id}` : boardHref({ projectId, status }) }];
  };
  return [
    ...entry("plans", "awaiting-approval", (n) => t("board.needsPlans", { count: n })),
    ...entry("reviews", "in-review", (n) => t("board.needsReviews", { count: n })),
  ];
}
