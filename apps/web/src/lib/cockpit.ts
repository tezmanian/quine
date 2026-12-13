import type { CockpitNeedsYou, CockpitTaskRef, CockpitView, NeedsYouKind } from "./types";
import { boardHref } from "./board-filter";
import { ticketNumber } from "./board-card";
import { formatUsd } from "./usage";

/** Reihenfolge der Gruppen in „Braucht dich“ (wie vom Server sortiert) */
export const NEEDS_YOU_KINDS: readonly NeedsYouKind[] = ["approval", "question", "merge", "abandoned"];

/** Einträge je Art; Arten ohne Eintrag fehlen */
export function groupNeedsYou(items: readonly CockpitNeedsYou[]): { kind: NeedsYouKind; items: CockpitNeedsYou[] }[] {
  return NEEDS_YOU_KINDS.map((kind) => ({ kind, items: items.filter((i) => i.kind === kind) })).filter((g) => g.items.length > 0);
}

/** Aufgabenseite; dort wird freigegeben, geantwortet, gemergt oder neu gestartet */
export const taskHref = (taskId: string): string => `/tasks/${taskId}`;

/** Ziel der Zahl „Als Nächstes“ (ganze Warteschlange) */
export const queueHref = (): string => "/queue";

/** Ziel „Alle im Board“ je Art einer Gruppe: der Zustand der Aufgaben als Spaltenfilter */
const KIND_STATUS: Record<NeedsYouKind, string> = { approval: "awaiting-approval", question: "waiting-for-info", merge: "in-review", abandoned: "failed" };
export const kindBoardHref = (kind: NeedsYouKind, projectId?: string): string => boardHref({ status: KIND_STATUS[kind], ...(projectId ? { projectId } : {}) });

/** Ticketnummer (`#84`) oder nichts */
export const ticketOf = (task: Pick<CockpitTaskRef, "source">): string | undefined => ticketNumber(task);

/** Alte Board-Adressen (`/?status=…`, `/?q=…`, `/?filter=…`) gehören zu `/board`; sonst `undefined` (das Cockpit bleibt). */
export function legacyBoardRedirect(params: { get(name: string): string | null }): string | undefined {
  const keys = ["q", "filter", "status"] as const;
  if (!keys.some((k) => (params.get(k) ?? "") !== "")) return undefined;
  const p = new URLSearchParams();
  for (const name of ["project", ...keys]) {
    const v = params.get(name);
    if (v) p.set(name, v);
  }
  return `/board?${p.toString()}`;
}

/** API-Preis heute: „—“ ohne Läufe; bei unvollständiger Summe mit Marker `+` (der Aufrufer erklärt ihn) */
export function apiCostText(cost: CockpitView["today"]["apiCost"], locale: string): string {
  if (cost.runs === 0) return "—";
  const text = formatUsd(cost.costUsd, locale) ?? "—";
  return cost.incomplete ? `${text}+` : text;
}

/** Auslastung der Worker in Prozent (0–100); ohne Plätze 0 */
export function workerLoad(workers: Pick<CockpitView["workers"], "slots" | "busy">): number {
  if (workers.slots <= 0) return 0;
  return Math.min(100, Math.round((workers.busy / workers.slots) * 100));
}

/** Alle Bereiche leer: das Cockpit zeigt dann den Hinweis „nichts zu tun“ */
export function isQuiet(view: CockpitView): boolean {
  return view.needsYou.total + view.running.total + view.next.total + view.recentlyMerged.total === 0;
}

/** „+N weitere“, wenn der Server wegen des Limits Einträge weggelassen hat */
export const hiddenCount = (section: { items: readonly unknown[]; total: number }): number => Math.max(0, section.total - section.items.length);

/** Mehr Jobs als Plätze (z. B. nach dem Senken der Kapazität): die Plätze werden abgebaut, sobald Jobs enden. */
export function isShrinking(busy: number, slots: number): boolean {
  return busy > slots;
}
