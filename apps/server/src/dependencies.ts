import type { Id, Task, TaskStatus, TrackerBlocker } from "@quine/plugin-sdk";
import { neutralize } from "./ticket-comment.js";

/** Status, in denen Reihenfolge und Abhängigkeiten aus dem Ticket noch übernommen werden (Entscheidung 0020): `new` bis `queued`. */
export const SYNCABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["new", "triage", "waiting-for-info", "planning", "awaiting-approval", "approved", "queued"]);

/** Status, ab denen der Zustand zur Aufgabe in `intake.json` nicht mehr gebraucht wird (Lauf gestartet oder erledigt). */
export const SETTLED_OR_RUNNING: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["running", "in-review", "done", "failed", "cancelled"]);

/** Höchstzahl der `listBlockers`-Aufrufe je Projekt und Durchlauf. */
export const MAX_BLOCKER_CALLS = 50;

// ---- Priorität ---------------------------------------------------------------

export const PRIORITY_LABEL = /^quine-prio:([0-3])$/;

/**
 * Priorität aus den Labels `quine-prio:0` bis `quine-prio:3` (0 = höchste). Sind mehrere gesetzt, gilt die kleinste Zahl;
 * ungültige Labels werden ignoriert; ohne gültiges Label gilt 1.
 */
export function priorityFromLabels(labels: readonly string[]): number {
  let best: number | undefined;
  for (const label of labels) {
    const m = PRIORITY_LABEL.exec(label);
    if (m) best = Math.min(best ?? 3, Number(m[1]));
  }
  return best ?? 1;
}

// ---- Abbildung ----------------------------------------------------------------

export interface Mapped {
  /** Aufgaben (beliebiges Projekt), die zu Blockern des Tickets gehören */
  deps: Id[];
  /** Offene Blocker ohne Quine-Aufgabe (`externalId`) */
  external: string[];
}

/**
 * Bildet die Blocker eines Tickets ab: mit Quine-Aufgabe (gleiche `externalId`) → Abhängigkeit; sonst offen → externer Blocker,
 * geschlossen → erfüllt. Ein Blocker, der das Ticket selbst ist, wird ignoriert. Reihenfolge und Duplikate werden bereinigt.
 */
export function mapBlockers(self: Task, blockers: readonly TrackerBlocker[], tasks: readonly Task[]): Mapped {
  const byExternal = new Map<string, Task>();
  for (const t of tasks) {
    if (t.source.kind === "tracker" && t.source.externalId !== undefined && t.id !== self.id && !byExternal.has(t.source.externalId)) byExternal.set(t.source.externalId, t);
  }
  const deps = new Set<Id>();
  const external = new Set<string>();
  for (const b of blockers) {
    if (b.externalId === self.source.externalId) continue;
    const task = byExternal.get(b.externalId);
    if (task) deps.add(task.id);
    else if (!b.closed) external.add(b.externalId);
  }
  return { deps: [...deps], external: [...external].sort() };
}

/**
 * Neue `dependsOn`: die alten ohne die, die vom Ticket stammten, plus die neuen aus dem Ticket; ohne Duplikate und ohne die Aufgabe selbst.
 * `ticketDeps` sind nur die Einträge, die wirklich aus dem Ticket kommen (was schon von Hand gesetzt ist, bleibt „von Hand“).
 */
export function mergeDependsOn(self: Id, oldDependsOn: readonly Id[], oldTicketDeps: readonly Id[], fromTicket: readonly Id[]): { dependsOn: Id[]; ticketDeps: Id[] } {
  const oldTicket = new Set(oldTicketDeps);
  const manual = oldDependsOn.filter((id) => !oldTicket.has(id) && id !== self);
  const manualSet = new Set(manual);
  const ticketDeps = [...new Set(fromTicket)].filter((id) => id !== self && !manualSet.has(id));
  return { dependsOn: [...new Set([...manual, ...ticketDeps])], ticketDeps };
}

/** Würde `dependsOn` für `self` einen Kreis ergeben? Berücksichtigt alle Aufgaben (auch andere Projekte, auch per API gesetzte Einträge). */
export function findCycle(tasks: readonly Pick<Task, "id" | "dependsOn">[], self: Id, dependsOn: readonly Id[]): Id[] | undefined {
  const graph = new Map<Id, readonly Id[]>(tasks.map((t) => [t.id, t.dependsOn]));
  graph.set(self, dependsOn);
  // Tiefensuche von `self` aus; ein Kreis durch `self` liegt vor, wenn ein Weg zu `self` zurückführt.
  const visited = new Set<Id>();
  const path: Id[] = [];
  const visit = (id: Id): Id[] | undefined => {
    path.push(id);
    for (const next of graph.get(id) ?? []) {
      if (next === self) return [...path, self];
      if (visited.has(next)) continue;
      visited.add(next);
      const found = visit(next);
      if (found) return found;
    }
    path.pop();
    return undefined;
  };
  return visit(self);
}

// ---- Texte ---------------------------------------------------------------------

/** Kurzform für das Ticket: Nummern im selben Repo als `#31`, sonst die volle `externalId`. */
export function shortRef(externalId: string, ownExternalId: string | undefined): string {
  const hash = externalId.lastIndexOf("#");
  const ownHash = ownExternalId?.lastIndexOf("#") ?? -1;
  if (hash > 0 && ownExternalId !== undefined && ownHash > 0 && externalId.slice(0, hash) === ownExternalId.slice(0, ownHash)) return externalId.slice(hash);
  return externalId;
}

const STATE_TEXT: Partial<Record<TaskStatus, string>> = { cancelled: "abgebrochen", failed: "fehlgeschlagen" };

/** Zustand einer Abhängigkeit, wie ihn das Ticket liest: „noch nicht gemergt“, „abgebrochen“ oder „fehlgeschlagen“. */
export function dependencyState(status: TaskStatus): string {
  return STATE_TEXT[status] ?? "noch nicht gemergt";
}

export interface WaitItem {
  ref: string;
  state: string;
}

/** Eintrag je offener Abhängigkeit (Quine-Aufgabe nicht `done`) und je externem Blocker, sortiert, damit der Schlüssel stabil ist. */
export function waitItems(self: Task, dependencies: readonly Task[], external: readonly string[]): WaitItem[] {
  const items: WaitItem[] = [];
  for (const dep of dependencies) {
    if (dep.status === "done") continue;
    const ref = dep.source.externalId !== undefined ? shortRef(dep.source.externalId, self.source.externalId) : `Aufgabe ${dep.id.slice(0, 8)}`;
    items.push({ ref, state: dependencyState(dep.status) });
  }
  for (const id of external) items.push({ ref: shortRef(id, self.source.externalId), state: "offen" });
  return items.sort((a, b) => a.ref.localeCompare(b.ref) || a.state.localeCompare(b.state));
}

/** Schlüssel für „einmal je Stand“: sortierte Blocker samt Zustand. */
export function waitKey(taskId: Id, items: readonly WaitItem[]): string {
  return `waiting:${taskId}:${items.map((i) => `${i.ref} (${i.state})`).join(",")}`;
}

/** „Wartet auf #31 (noch nicht gemergt), owner/x#5 (offen).“ Texte aus Tickets werden entschärft. */
export function waitComment(items: readonly WaitItem[]): string {
  return `Wartet auf ${items.map((i) => neutralize(`${i.ref} (${i.state})`)).join(", ")}.`;
}

/** Kommentar bei einem Kreis. */
export function cycleComment(blockers: readonly string[]): string {
  return `Die Blocker dieses Tickets (${blockers.map((b) => neutralize(b)).join(", ")}) ergeben einen Kreis: Eine Aufgabe würde auf sich selbst warten. Quine übernimmt sie deshalb nicht. Bitte „blocked by“ im Ticket korrigieren.`;
}
