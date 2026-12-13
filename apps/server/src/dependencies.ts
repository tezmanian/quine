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

/** Priorität ohne Label: die mittlere Stufe von 0–3, damit sich Tickets mit `quine-prio:0`/`1` noch vordrängen lassen. */
export const DEFAULT_PRIORITY = 2;

/**
 * Priorität aus den Labels `quine-prio:0` bis `quine-prio:3` (0 = höchste). Sind mehrere gesetzt, gilt die kleinste Zahl;
 * ungültige Labels werden ignoriert; ohne gültiges Label gilt `DEFAULT_PRIORITY` (2).
 */
export function priorityFromLabels(labels: readonly string[]): number {
  let best: number | undefined;
  for (const label of labels) {
    const m = PRIORITY_LABEL.exec(label);
    if (m) best = Math.min(best ?? 3, Number(m[1]));
  }
  return best ?? DEFAULT_PRIORITY;
}

// ---- Abbildung ----------------------------------------------------------------

export interface Mapped {
  /** Aufgaben (beliebiges Projekt), die zu Blockern des Tickets gehören */
  deps: Id[];
  /** Offene Blocker ohne Quine-Aufgabe (`externalId`) */
  external: string[];
  /** Davon die Blocker-Aufgaben, deren Ticket mit Grund „completed“ geschlossen ist (Entscheidung 0028) */
  completed: Id[];
}

/** Endzustände eines Blockers, bei denen ein Mensch die Abhängigkeit ignorieren darf (Entscheidung 0028). */
export const IGNORABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["cancelled", "rejected", "failed"]);

export function canIgnore(status: TaskStatus): boolean {
  return IGNORABLE.has(status);
}

/**
 * Ist die Abhängigkeit erfüllt (Entscheidung 0028)? Ja, wenn die Aufgabe `done` ist, ihr Ticket mit Grund „completed“ geschlossen
 * ist (`ticketCompleted`: Blocker-Aufgaben, aus dem Abgleich) oder ein Mensch sie ignoriert hat (`self.ignoredDependencies`).
 */
export function isDependencySatisfied(self: Pick<Task, "ignoredDependencies">, dep: Pick<Task, "id" | "status">, ticketCompleted: ReadonlySet<Id>): boolean {
  return dep.status === "done" || ticketCompleted.has(dep.id) || (self.ignoredDependencies?.includes(dep.id) ?? false);
}

/** Ist `a` jünger als `b`? Nach `createdAt`, bei Gleichstand nach `id` (UUIDv7, zeitlich geordnet). */
export function isNewerTask(a: Pick<Task, "id" | "createdAt">, b: Pick<Task, "id" | "createdAt">): boolean {
  const diff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
  return diff > 0 || (diff === 0 && a.id > b.id);
}

/** Jüngste Tracker-Aufgabe zu einem Ticket (zu einer `externalId` kann es nach einer Neuannahme mehrere geben). */
export function latestTaskFor<T extends Pick<Task, "id" | "createdAt" | "source">>(tasks: readonly T[], externalId: string): T | undefined {
  let latest: T | undefined;
  for (const t of tasks) {
    if (t.source.kind !== "tracker" || t.source.externalId !== externalId) continue;
    if (!latest || isNewerTask(t, latest)) latest = t;
  }
  return latest;
}

/**
 * Bildet die Blocker eines Tickets ab: mit Quine-Aufgabe (gleiche `externalId`) → Abhängigkeit; sonst offen → externer Blocker,
 * geschlossen → erfüllt. Ein Blocker, der das Ticket selbst ist, wird ignoriert. Reihenfolge und Duplikate werden bereinigt.
 * `completed`: Blocker mit Quine-Aufgabe, deren Ticket geschlossen ist und den Grund „completed“ hat („not planned“ und fehlender Grund zählen nicht).
 */
export function mapBlockers(self: Task, blockers: readonly TrackerBlocker[], tasks: readonly Task[]): Mapped {
  const byExternal = new Map<string, Task>();
  for (const t of tasks) {
    if (t.source.kind !== "tracker" || t.source.externalId === undefined || t.id === self.id) continue;
    const known = byExternal.get(t.source.externalId);
    if (!known || isNewerTask(t, known)) byExternal.set(t.source.externalId, t); // mehrere Aufgaben zum Ticket: die jüngste zählt
  }
  const deps = new Set<Id>();
  const external = new Set<string>();
  const completed = new Set<Id>();
  for (const b of blockers) {
    if (b.externalId === self.source.externalId) continue;
    const task = byExternal.get(b.externalId);
    if (task) {
      deps.add(task.id);
      if (b.closed && b.closeReason === "completed") completed.add(task.id);
    } else if (!b.closed) external.add(b.externalId);
  }
  return { deps: [...deps], external: [...external].sort(), completed: [...completed] };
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

const STATE_TEXT: Partial<Record<TaskStatus, string>> = { cancelled: "abgebrochen", rejected: "abgelehnt", failed: "fehlgeschlagen" };

/** Zustand einer Abhängigkeit, wie ihn das Ticket liest: „noch nicht gemergt“, „abgebrochen“ oder „fehlgeschlagen“. */
export function dependencyState(status: TaskStatus): string {
  return STATE_TEXT[status] ?? "noch nicht gemergt";
}

export interface WaitItem {
  ref: string;
  state: string;
}

/**
 * Eintrag je offener Abhängigkeit (nicht erfüllt: Aufgabe nicht `done`, Ticket nicht „completed“ geschlossen, nicht ignoriert) und
 * je externem Blocker, sortiert, damit der Schlüssel stabil ist.
 */
export function waitItems(self: Task, dependencies: readonly Task[], external: readonly string[], ticketCompleted: ReadonlySet<Id> = new Set()): WaitItem[] {
  const items: WaitItem[] = [];
  for (const dep of dependencies) {
    if (isDependencySatisfied(self, dep, ticketCompleted)) continue;
    const ref = dependencyRef(self, dep);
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

/** „#117 wurde abgebrochen; ignorieren in der Web-UI oder Ticket schließen“ (Entscheidung 0028). Die Referenz stammt aus Ticket-Texten und wird entschärft. */
export function dependencyEndedComment(ref: string, status: TaskStatus): string {
  const verb = status === "failed" ? "ist fehlgeschlagen" : status === "rejected" ? "wurde abgelehnt" : "wurde abgebrochen";
  return `${neutralize(ref)} ${verb}; ignorieren in der Web-UI oder Ticket schließen`;
}

/** Kommentar bei einem Kreis. */
export function cycleComment(blockers: readonly string[]): string {
  return `Die Blocker dieses Tickets (${blockers.map((b) => neutralize(b)).join(", ")}) ergeben einen Kreis: Eine Aufgabe würde auf sich selbst warten. Quine übernimmt sie deshalb nicht. Bitte „blocked by“ im Ticket korrigieren.`;
}

// ---- Planung wartet (Nachtrag zu Entscheidung 0020) ------------------------------

/** Status, in denen ein Plan noch ersetzt werden darf: der Bau hat noch nicht begonnen. */
export const REPLANNABLE: ReadonlySet<TaskStatus> = new Set<TaskStatus>(["awaiting-approval", "approved", "queued"]);

export interface StaleReason {
  /** Abhängigkeiten, die erst nach dem Plan erledigt wurden */
  dependencies: Task[];
  /** Externe Blocker (`externalId`), die beim Plan offen waren und inzwischen geschlossen sind */
  external: string[];
}

/**
 * Welche Abhängigkeiten oder externen Blocker wurden erst nach dem Plan erledigt? Dann passt der Plan womöglich nicht mehr zur
 * Umsetzung des Vorgängers. Abhängigkeit: Status `done` und `updatedAt` später als `planFinishedAt` (Ende des letzten erfolgreichen
 * `plan`-Laufs), oder per Ticket erfüllt bzw. nach dem Plan ignoriert (`ignoredAfterPlan`), ohne `done` zu sein. Externer Blocker: stand beim Plan in `planExternal` und ist jetzt nicht mehr offen. Ohne Plan-Zeitpunkt: `undefined`.
 */
export function stalePlanReason(input: {
  dependencies: readonly Task[];
  planFinishedAt: string | undefined;
  planExternal: readonly string[];
  openExternal: readonly string[];
  /** Abhängigkeiten, deren Ticket jetzt „completed“ geschlossen ist (Entscheidung 0028) */
  ticketCompleted?: ReadonlySet<Id>;
  /** Abhängigkeiten, die beim Plan schon per Ticket erfüllt waren */
  planTicketCompleted?: readonly Id[];
  /** Ignorierte Abhängigkeiten, deren Ignorieren nach dem Ende des Plan-Laufs liegt (Entscheidung 0028, Regel 4) */
  ignoredAfterPlan?: ReadonlySet<Id>;
}): StaleReason | undefined {
  if (input.planFinishedAt === undefined) return undefined;
  const planAt = Date.parse(input.planFinishedAt);
  if (Number.isNaN(planAt)) return undefined;
  const open = new Set(input.openExternal);
  const atPlan = new Set(input.planTicketCompleted ?? []);
  const dependencies = input.dependencies.filter(
    (d) =>
      d.status === "done"
        ? Date.parse(d.updatedAt) > planAt
        : ((input.ticketCompleted?.has(d.id) ?? false) && !atPlan.has(d.id)) || (input.ignoredAfterPlan?.has(d.id) ?? false),
  );
  const external = input.planExternal.filter((id) => !open.has(id));
  if (dependencies.length === 0 && external.length === 0) return undefined;
  return { dependencies, external };
}

/** Bezeichnung einer Abhängigkeit im Ticket: `#31` oder, ohne Ticket, `Aufgabe <Kurz-ID>`. */
export function dependencyRef(self: Task, dep: Task): string {
  return dep.source.externalId !== undefined ? shortRef(dep.source.externalId, self.source.externalId) : `Aufgabe ${dep.id.slice(0, 8)}`;
}

export interface ReplanRefs {
  /** Inzwischen gemergte Abhängigkeiten (Kurzform) */
  merged: readonly string[];
  /** Inzwischen geschlossene externe Blocker (Kurzform) */
  closed: readonly string[];
  /** Inzwischen ignorierte Abhängigkeiten (Kurzform) */
  ignored?: readonly string[];
}

const list = (refs: readonly string[]): string => refs.map((r) => neutralize(r)).join(", ");

/** „Plan wird neu erstellt, weil #31 inzwischen gemergt ist“ (externe Blocker: „… geschlossen ist“). Referenzen werden entschärft. */
export function replanComment(refs: ReplanRefs): string {
  const parts: string[] = [];
  if (refs.merged.length > 0) parts.push(`${list(refs.merged)} inzwischen gemergt ${refs.merged.length > 1 ? "sind" : "ist"}`);
  if (refs.closed.length > 0) parts.push(`${list(refs.closed)} inzwischen geschlossen ${refs.closed.length > 1 ? "sind" : "ist"}`);
  if (refs.ignored && refs.ignored.length > 0) parts.push(`${list(refs.ignored)} inzwischen ignoriert ${refs.ignored.length > 1 ? "wurden" : "wurde"}`);
  return `Plan wird neu erstellt, weil ${parts.join(" und ")}`;
}

/** Schlüssel für „einmal je Stand“ des Neuplanens: der Auslöser (sortierte Abhängigkeiten und Blocker). */
export function replanTrigger(reason: StaleReason): string {
  return [...reason.dependencies.map((d) => d.id), ...reason.external].sort().join(",");
}

/**
 * „Plane, sobald #31 gemergt ist“, solange die Planung auf offene Abhängigkeiten oder externe Blocker wartet. Ist eine Abhängigkeit
 * abgebrochen oder fehlgeschlagen, steht das dabei. Texte aus Tickets werden entschärft.
 */
export function planWaitComment(items: readonly WaitItem[]): string {
  const parts = items.map((i) => {
    const ref = neutralize(i.ref);
    if (i.state === "offen") return `${ref} geschlossen ist`;
    const note = i.state === "noch nicht gemergt" ? "" : ` (${neutralize(i.state)})`;
    return `${ref} gemergt ist${note}`;
  });
  return `Plane, sobald ${parts.join(" und ")}`;
}
