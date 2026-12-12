import type { TFunction } from "@/i18n/translate";
import { ticketNumber } from "./board-card";
import type { NavItem } from "./nav";
import type { TaskView } from "./types";

/** Höchstens so viele Aufgaben gehen an den Browser (die zuletzt aktualisierten), damit das HTML jeder Seite nicht mit der Aufgabenzahl wächst. */
export const MAX_PALETTE_TASKS = 500;
/** Treffer je Gruppe */
export const GROUP_LIMIT = 8;
/** Zeitlimit für die zweite Taste einer Folge wie `g b` */
export const SEQUENCE_TIMEOUT_MS = 1000;

export type EntryKind = "action" | "task" | "project" | "page";
/** Reihenfolge der Gruppen in der Palette */
export const GROUPS: readonly EntryKind[] = ["action", "task", "project", "page"];

/** Schlanke Aufgabe für die Palette: nur Felder, die der Benutzer ohnehin sieht. */
export interface PaletteTask {
  id: string;
  title: string;
  /** `#123`, wenn die Aufgabe aus einem Ticket stammt */
  ticket?: string;
  projectName: string;
  status: string;
}

export interface PaletteProject {
  id: string;
  name: string;
}

export interface PaletteEntry {
  /** eindeutig über alle Gruppen */
  id: string;
  kind: EntryKind;
  label: string;
  /** Zusatz neben dem Namen (Ticket, Projekt, Status) */
  hint?: string;
  href?: string;
  /** Text, in dem gesucht wird (klein geschrieben) */
  haystack: string;
  /** nur Ticket-Nummer (ohne `#`), für `#12` und `12` */
  ticket?: string;
}

/** Aus den Aufgaben der Seite die schlanke Liste: neueste zuerst, höchstens `limit`. */
export function slimTasks(tasks: readonly TaskView[], projects: readonly PaletteProject[], limit = MAX_PALETTE_TASKS): PaletteTask[] {
  const names = new Map(projects.map((p) => [p.id, p.name]));
  return [...tasks]
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0))
    .slice(0, Math.max(0, limit))
    .map((x) => {
      const ticket = ticketNumber(x);
      return { id: x.id, title: x.title, ...(ticket ? { ticket } : {}), projectName: names.get(x.projectId) ?? "", status: x.status };
    });
}

export interface EntrySources {
  t: TFunction;
  pages: readonly NavItem[];
  projects: readonly PaletteProject[];
  tasks: readonly PaletteTask[];
  statusLabel?: (status: string) => string;
}

/** Seiten, Projekte und Aufgaben als Einträge (Aktionen kommen von den Seiten und werden getrennt ergänzt). */
export function buildEntries({ t, pages, projects, tasks, statusLabel }: EntrySources): PaletteEntry[] {
  const out: PaletteEntry[] = [];
  for (const p of pages) {
    const label = t(p.labelKey);
    out.push({ id: `page:${p.href}`, kind: "page", label, href: p.href, haystack: label.toLowerCase() });
  }
  for (const p of projects) out.push({ id: `project:${p.id}`, kind: "project", label: p.name, href: `/board?project=${encodeURIComponent(p.id)}`, haystack: p.name.toLowerCase() });
  for (const x of tasks) {
    const hint = [x.ticket, x.projectName, statusLabel ? statusLabel(x.status) : x.status].filter((s): s is string => s !== undefined && s !== "").join(" · ");
    out.push({
      id: `task:${x.id}`,
      kind: "task",
      label: x.title,
      hint,
      href: `/tasks/${x.id}`,
      haystack: `${x.title} ${x.ticket ?? ""} ${x.projectName}`.toLowerCase(),
      ...(x.ticket ? { ticket: x.ticket.replace(/^#/, "") } : {}),
    });
  }
  return out;
}

/** Aktion einer Seite (z. B. „Plan freigeben“) als Eintrag. */
export function actionEntry(a: { id: string; label: string }): PaletteEntry {
  return { id: `action:${a.id}`, kind: "action", label: a.label, haystack: a.label.toLowerCase() };
}

/** Treffer: Teilstring ohne Rücksicht auf Groß-/Kleinschreibung; `#12` und `12` treffen die Ticket-Nummer genau. Wertung: Anfang vor Mitte. */
function score(entry: PaletteEntry, q: string): number | undefined {
  const num = /^#?(\d+)$/.exec(q)?.[1];
  if (num !== undefined && entry.ticket !== undefined) {
    if (entry.ticket === num) return 0;
    if (q.startsWith("#")) return entry.ticket.startsWith(num) ? 2 : undefined;
  }
  const bare = q.startsWith("#") ? q.slice(1) : q;
  if (bare === "") return q === "" ? 3 : undefined;
  const at = entry.haystack.indexOf(bare);
  if (at < 0) return undefined;
  return at === 0 ? 1 : 3;
}

export interface EntryGroup {
  kind: EntryKind;
  entries: PaletteEntry[];
}

/** Suche in allen Einträgen; ergibt nur nichtleere Gruppen in fester Reihenfolge, je Gruppe höchstens `limit`. Leere Anfrage: die ersten je Gruppe. */
export function searchEntries(entries: readonly PaletteEntry[], query: string, limit = GROUP_LIMIT): EntryGroup[] {
  const q = query.trim().toLowerCase();
  const groups: EntryGroup[] = [];
  for (const kind of GROUPS) {
    const hits = entries
      .map((e, i) => ({ e, i, s: e.kind === kind ? score(e, q) : undefined }))
      .filter((h): h is { e: PaletteEntry; i: number; s: number } => h.s !== undefined)
      .sort((a, b) => a.s - b.s || a.i - b.i)
      .slice(0, limit)
      .map((h) => h.e);
    if (hits.length > 0) groups.push({ kind, entries: hits });
  }
  return groups;
}

// ---- Kürzel --------------------------------------------------------------------------------------------------------

export type ShortcutId = "go-board" | "go-archive" | "search" | "log" | "prev-run" | "next-run" | "help";

export interface Shortcut {
  id: ShortcutId;
  /** Tasten der Folge, z. B. `["g", "b"]` */
  keys: readonly string[];
  /** Schlüssel der Beschreibung in `palette.json` */
  labelKey: string;
  scope: "global" | "task";
}

/** Einzige Quelle für Verhalten und Hilfe-Dialog. */
export const SHORTCUTS: readonly Shortcut[] = [
  { id: "go-board", keys: ["g", "b"], labelKey: "palette.shortcuts.goBoard", scope: "global" },
  { id: "go-archive", keys: ["g", "a"], labelKey: "palette.shortcuts.goArchive", scope: "global" },
  { id: "search", keys: ["/"], labelKey: "palette.shortcuts.search", scope: "global" },
  { id: "help", keys: ["?"], labelKey: "palette.shortcuts.help", scope: "global" },
  { id: "log", keys: ["l"], labelKey: "palette.shortcuts.log", scope: "task" },
  { id: "prev-run", keys: ["["], labelKey: "palette.shortcuts.prevRun", scope: "task" },
  { id: "next-run", keys: ["]"], labelKey: "palette.shortcuts.nextRun", scope: "task" },
];

export type SequenceResult = { type: "none" } | { type: "pending" } | { type: "match"; id: ShortcutId };

/**
 * Zustandsautomat für Ein- und Zwei-Tasten-Folgen. `feed` bekommt die Taste und die Zeit; eine Folge, deren zweite Taste später als
 * `SEQUENCE_TIMEOUT_MS` kommt oder eine andere Taste ist, wird verworfen (die neue Taste zählt dann als Anfang).
 */
export function createSequencer(shortcuts: readonly Shortcut[] = SHORTCUTS, timeout = SEQUENCE_TIMEOUT_MS) {
  let buffer: string[] = [];
  let startedAt = 0;
  const prefixes = (keys: readonly string[]) => shortcuts.filter((s) => s.keys.length > keys.length && keys.every((k, i) => s.keys[i] === k));
  const exact = (keys: readonly string[]) => shortcuts.find((s) => s.keys.length === keys.length && keys.every((k, i) => s.keys[i] === k));
  const step = (keys: string[]): SequenceResult => {
    const hit = exact(keys);
    if (hit && prefixes(keys).length === 0) return { type: "match", id: hit.id };
    if (prefixes(keys).length > 0) return { type: "pending" };
    return hit ? { type: "match", id: hit.id } : { type: "none" };
  };
  return {
    feed(key: string, now: number): SequenceResult {
      if (buffer.length > 0 && now - startedAt > timeout) buffer = [];
      let keys = [...buffer, key];
      let res = step(keys);
      if (res.type === "none" && buffer.length > 0) {
        keys = [key];
        res = step(keys);
      }
      if (res.type === "pending") {
        if (buffer.length === 0 || keys.length === 1) startedAt = now;
        buffer = keys;
      } else buffer = [];
      return res;
    },
    reset() {
      buffer = [];
    },
  };
}

/** Das Ereignis, soweit für die Entscheidung nötig (strukturell, damit Tests ohne DOM-Ereignis auskommen). */
export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  defaultPrevented?: boolean;
  target?: EventTarget | null;
}

const FIELD = /^(input|textarea|select)$/i;

/** Liegt das Ziel in einem Eingabefeld oder bearbeitbaren Bereich? */
export function isEditable(target: EventTarget | null | undefined): boolean {
  const el = target as { tagName?: string; isContentEditable?: boolean; getAttribute?: (n: string) => string | null } | null | undefined;
  if (!el || typeof el.tagName !== "string") return false;
  if (FIELD.test(el.tagName) || el.isContentEditable === true) return true;
  const ce = el.getAttribute?.("contenteditable");
  return ce !== null && ce !== undefined && ce !== "false";
}

/**
 * Soll das Kürzel ignoriert werden? Ja in Feldern, mit Strg/Cmd/Alt (Browser- und Systemkürzel; Strg/Cmd+K behandelt die Palette selbst),
 * bei offenem Dialog, bei IME-Eingabe und wenn schon jemand das Ereignis behandelt hat. Umschalt ist erlaubt (`?`).
 */
export function ignoreShortcut(event: KeyLike, dialogOpen = false): boolean {
  if (dialogOpen || event.isComposing === true || event.defaultPrevented === true) return true;
  if (event.ctrlKey === true || event.metaKey === true || event.altKey === true) return true;
  return isEditable(event.target);
}

/** Ist es Strg+K bzw. Cmd+K? */
export const isPaletteKey = (event: Pick<KeyLike, "key" | "ctrlKey" | "metaKey" | "altKey">): boolean => event.key.toLowerCase() === "k" && (event.ctrlKey === true || event.metaKey === true) && event.altKey !== true;
