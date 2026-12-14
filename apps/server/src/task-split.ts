import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Plan, Project, Task, TaskStatus } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { SYSTEM_AUDIT_ACTOR, type AuditInput } from "./audit-log.js";
import { auditedTrackerExtensions, hasTrackerMethod, sanitizeLine, sanitizeText, type CapabilityCache } from "./tracker-extensions.js";
import { neutralize, withMarker } from "./ticket-comment.js";

/**
 * Große Aufgaben in Teil-Tickets zerlegen (Entscheidung 0040, Baustein A).
 *
 * Mit `planning.split = suggest` darf der Planer statt eines Plans eine **Zerlegung** vorschlagen (`split` in `plan.json`). Das SDK kennt
 * dafür weder ein Feld am Plan noch einen Status; der Server legt die Zerlegung deshalb als Datei neben dem Plan ab (`task-split.json`,
 * je Plan-ID) und speichert im Plan eine lesbare Fassung (Zusammenfassung = Begründung, Schritte = Teile mit Abhängigkeiten), damit
 * Freigabe, Anzeige und Prüfer ohne SDK-Änderung funktionieren.
 *
 * Nach der Freigabe (gleiche Rechte wie bei einem Plan) legt `TaskSplits.approved` die Teil-Tickets im Tracker an: je Teil `createIssue`
 * mit Marker (`quine:split parent=<id> index=<n>`), danach `addSubIssue` zum Eltern-Ticket und `addBlocker` je Abhängigkeit. Der
 * Fortschritt steht nach jedem Schritt in der Datei, vor dem Anlegen wird nach dem Marker gesucht: Ein zweiter Versuch (Neustart,
 * Teilfehler) legt nichts doppelt an und holt fehlende Verknüpfungen nach. Der Zustand „zerlegt“ ist abgeleitet: Hat der freigegebene
 * Plan einen Eintrag hier, startet der Scheduler keinen Build; die Aufgabe bleibt im Status, den die Freigabe ihr gab.
 *
 * Teil-Tickets tragen den Marker und werden nie weiter zerlegt (Tiefe 1). Fremdtext (Titel, Texte des Planers) wird wie bei jedem vom
 * Server angelegten Ticket entschärft (`sanitizeLine`/`sanitizeText`, Labels `quine:*` bleiben tabu).
 */

export type SplitMode = "off" | "suggest";

/** Art des Markers im Ticket-Text und im Kommentar */
export const SPLIT_MARKER_ART = "split";
export const MIN_PARTS = 2;
export const MAX_PARTS = 10;
/** Label am Ticket, das dem Planer nahelegt zu zerlegen (nur mit `planning.split = suggest`) */
export const EPIC_LABEL = "quine:epic";

const MAX_TITLE_PART = 200;
const MAX_FILES = 30;
const MAX_FILE = 300;

const prose = (max: number) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v.map((x) => `- ${x.trim()}`).join("\n") : v).trim())
    .pipe(z.string().max(max));

const partSchema = z.object({
  title: z.string().trim().min(1, "title fehlt").max(MAX_TITLE_PART),
  goal: prose(2000).pipe(z.string().min(1, "goal fehlt")),
  scope: prose(3000).default(""),
  acceptance: prose(2000).default(""),
  files: z.array(z.string()).max(MAX_FILES).default([]),
  /** Nummern (ab 1) der Teile, die vorher fertig sein müssen */
  dependsOn: z.array(z.number().int()).max(MAX_PARTS).default([]),
  kind: z.string().trim().max(50).optional().catch(undefined),
});

/** `split` im Ergebnis eines plan-Jobs (Rohform; die Grenzen prüft `validateSplit`) */
export const splitSchema = z.object({
  reason: prose(1500).pipe(z.string().min(1, "reason fehlt")),
  sharedContext: prose(2000).default(""),
  parts: z.array(partSchema).min(1, "parts fehlt").max(MAX_PARTS),
});

export interface SplitPart {
  title: string;
  goal: string;
  scope: string;
  acceptance: string;
  files: string[];
  dependsOn: number[];
  kind?: string;
}
export interface Split {
  reason: string;
  sharedContext: string;
  parts: SplitPart[];
}

export type SplitValidation = { ok: true; split: Split } | { ok: false; issues: string[] };

/** Erste gefundene Abhängigkeitsschleife (als Nummern), sonst `undefined` */
function findCycle(parts: readonly SplitPart[]): number[] | undefined {
  const state = new Map<number, 1 | 2>(); // 1 = auf dem Pfad, 2 = fertig
  const path: number[] = [];
  const visit = (n: number): number[] | undefined => {
    state.set(n, 1);
    path.push(n);
    for (const d of parts[n - 1]?.dependsOn ?? []) {
      if (state.get(d) === 1) return [...path.slice(path.indexOf(d)), d];
      if (state.get(d) === undefined) {
        const found = visit(d);
        if (found) return found;
      }
    }
    path.pop();
    state.set(n, 2);
    return undefined;
  };
  for (let n = 1; n <= parts.length; n++) {
    if (state.get(n) === undefined) {
      const found = visit(n);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Prüft und entschärft eine Zerlegung: `MIN_PARTS`..`maxChildren` Teile, Abhängigkeiten nur auf andere vorhandene Teile, ohne
 * Doppelte und ohne Schleife. Alle Texte werden entschärft (Befehle, Marker, `@`-Erwähnungen).
 */
export function validateSplit(raw: unknown, maxChildren: number): SplitValidation {
  const parsed = splitSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, issues: parsed.error.issues.map((i) => `split.${i.path.join(".") || "(Wurzel)"}: ${i.message}`) };
  const limit = Math.min(Math.max(MIN_PARTS, maxChildren), MAX_PARTS);
  const data = parsed.data;
  const issues: string[] = [];
  if (data.parts.length < MIN_PARTS) issues.push(`split.parts: mindestens ${MIN_PARTS} Teile (sonst ist es ein normaler Plan)`);
  if (data.parts.length > limit) issues.push(`split.parts: höchstens ${limit} Teile (planning.split.maxChildren)`);
  const n = data.parts.length;
  const parts: SplitPart[] = data.parts.map((p, i) => {
    const deps = [...new Set(p.dependsOn)];
    if (deps.length !== p.dependsOn.length) issues.push(`split.parts.${i}.dependsOn: Nummern doppelt`);
    for (const d of deps) {
      if (d === i + 1) issues.push(`split.parts.${i}.dependsOn: Teil ${d} hängt von sich selbst ab`);
      else if (d < 1 || d > n) issues.push(`split.parts.${i}.dependsOn: Teil ${d} gibt es nicht (1 bis ${n})`);
    }
    const title = sanitizeLine(p.title, MAX_TITLE_PART);
    if (title === "") issues.push(`split.parts.${i}.title: leer`);
    const kind = p.kind === undefined ? undefined : sanitizeLine(p.kind, 50);
    return {
      title,
      goal: sanitizeText(p.goal, 2200),
      scope: sanitizeText(p.scope, 3200),
      acceptance: sanitizeText(p.acceptance, 2200),
      files: p.files.map((f) => sanitizeLine(f, MAX_FILE)).filter((f) => f !== ""),
      dependsOn: deps.filter((d) => d >= 1 && d <= n && d !== i + 1).sort((a, b) => a - b),
      ...(kind === undefined || kind === "" ? {} : { kind }),
    };
  });
  if (issues.length === 0) {
    const cycle = findCycle(parts);
    if (cycle) issues.push(`split.parts: Abhängigkeitsschleife ${cycle.join(" → ")}`);
  }
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, split: { reason: sanitizeText(data.reason, 1700), sharedContext: sanitizeText(data.sharedContext, 2200), parts } };
}

/** Lesbare Fassung für den gespeicherten Plan (`Plan` im SDK hat kein Feld für die Zerlegung) */
export function planFromSplit(split: Split): { summary: string; steps: string[]; files: string[] } {
  const files = [...new Set(split.parts.flatMap((p) => p.files))].slice(0, 200);
  return {
    summary: `Zerlegung in ${split.parts.length} Teil-Tickets: ${split.reason}`.slice(0, 2000),
    steps: split.parts.map((p, i) => `Teil ${i + 1}: ${p.title} – ${p.goal.replace(/\s+/g, " ").slice(0, 400)}${p.dependsOn.length > 0 ? ` (nach Teil ${p.dependsOn.join(", ")})` : ""}`),
    files,
  };
}

/** Text der Zerlegung für die Planprüfer (Daten, nicht Anweisungen); der Prüfer-Prompt bekommt ihn als Teil des Plans */
export function splitText(split: Split): string {
  return split.parts.map((p, i) => `Part ${i + 1}: ${p.title}\n  Goal: ${p.goal}\n  Scope: ${p.scope}\n  Acceptance: ${p.acceptance}\n  Depends on: ${p.dependsOn.join(", ") || "none"}`).join("\n");
}

/** Marker eines Teil-Tickets (ohne `<!-- -->`) */
export const childMarker = (parent: string, index: number, planId?: string): string => `quine:${SPLIT_MARKER_ART} parent=${parent}${planId === undefined ? "" : ` plan=${planId}`} index=${index}`;

const CHILD_MARKER = /<!--\s*quine:split parent=(\S+)(?: plan=\S+)? index=(\d{1,3})\s*-->/;

const CHILD_MARKER_PLAN = /<!--\s*quine:split parent=(\S+) plan=(\S+) index=(\d{1,3})\s*-->/;

/** Eltern-Ticket und Nummer aus dem Text eines Tickets, wenn es ein Teil-Ticket ist */
export function parseChildMarker(body: string): { parent: string; index: number } | undefined {
  const m = CHILD_MARKER.exec(body);
  return m ? { parent: m[1] as string, index: Number(m[2]) } : undefined;
}

/** Text eines Teil-Tickets: Kontext, Ziel, Umfang, Abnahme, Dateihinweise, Abhängigkeiten (für Menschen, Deutsch) */
export function childBody(split: Split, index: number, parent: string): string {
  const part = split.parts[index - 1] as SplitPart;
  const lines = [`Teil ${index} von ${split.parts.length} der Zerlegung von ${parent}.`];
  if (split.sharedContext !== "") lines.push("", "## Gemeinsamer Kontext", "", split.sharedContext);
  lines.push("", "## Ziel", "", part.goal);
  if (part.scope !== "") lines.push("", "## Umfang", "", part.scope);
  if (part.acceptance !== "") lines.push("", "## Abnahme und Tests", "", part.acceptance);
  if (part.files.length > 0) lines.push("", "## Hinweise auf Dateien", "", ...part.files.map((f) => `- \`${f.replace(/`/g, "'")}\``));
  if (part.dependsOn.length > 0) lines.push("", "## Abhängigkeiten", "", `Baut auf Teil ${part.dependsOn.join(", ")} auf (im Ticket als „blockiert von“ eingetragen).`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Zustand (task-split.json)
// ---------------------------------------------------------------------------

const childSchema = z.object({
  externalId: z.string(),
  url: z.string(),
  /** als Sub-Issue des Eltern-Tickets eingetragen */
  linked: z.boolean().default(false),
  /** Nummern der Teile, die als Blocker schon eingetragen sind */
  blockers: z.array(z.number().int()).default([]),
});
const entrySchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  split: splitSchema.transform((s) => s as unknown as Split),
  createdAt: z.string(),
  /** Wer die Zerlegung freigegeben hat (gesetzt = „zerlegt“, kein Bau) */
  approvedBy: z.string().optional(),
  approvedAt: z.string().optional(),
  children: z.record(childSchema).default({}),
  /**
   * Nummern der Teile, für die `createIssue` schon einmal gestartet wurde. Nur für diese sucht eine Wiederholung über den Marker nach einem
   * Ticket, das angelegt, aber nicht mehr gemerkt wurde; ohne Eintrag wird nie ein fremdes Ticket mit passendem Marker übernommen.
   */
  started: z.array(z.number().int()).default([]),
  /** Kommentar mit der Liste ist beauftragt */
  listed: z.boolean().default(false),
  /** Letzter Fehler beim Anlegen (erste Zeile), solange nicht alles angelegt ist */
  error: z.string().optional(),
  /** Baustein C: Eltern-Ticket als erledigt geschlossen (`completed`) bzw. wegen „Not planned“ offen gelassen (`not-planned-open`) */
  closed: z.object({ at: z.string(), kind: z.enum(["completed", "not-planned-open"]) }).optional(),
  /** Baustein C: Kosten-Summe der Teile ist beauftragt */
  costPosted: z.boolean().default(false),
});
type Entry = z.infer<typeof entrySchema>;
const taskNoteSchema = z.object({
  child: z.object({ parent: z.string(), index: z.number().int() }).optional(),
  epic: z.boolean().optional(),
});
type TaskNote = z.infer<typeof taskNoteSchema>;
const stateSchema = z.object({ plans: z.record(entrySchema).default({}), tasks: z.record(taskNoteSchema).default({}) });
type State = z.infer<typeof stateSchema>;

/** Zustand eines Teil-Tickets für das Schließen des Eltern-Tickets */
export type ChildState = "merged" | "closed-completed" | "closed-not-planned" | "open";
export type ParentOutcome = "waiting" | "completed" | "not-planned-open";

/**
 * Reine Auswertung (Entscheidung 0040, Baustein C): Das Eltern-Ticket ist nur dann ein Fall fürs Schließen, wenn alle Teile angelegt
 * sind (`complete`) und für jeden der `total` Teile ein Zustand vorliegt, der nicht `open` ist. Ein unbekannter Zustand (`undefined`)
 * gilt als offen (fail closed). Ein Teil mit „Not planned“ verhindert das Schließen: Der Mensch entscheidet.
 */
export function evaluateChildren(complete: boolean, total: number, states: readonly (ChildState | undefined)[]): ParentOutcome {
  if (!complete || total < 1 || states.length !== total || states.some((x) => x === undefined || x === "open")) return "waiting";
  return states.includes("closed-not-planned") ? "not-planned-open" : "completed";
}

const NOT_PLANNED = new Set(["not planned", "wontfix", "duplicate", "canceled", "cancelled"]);
const COMPLETED = new Set(["done", "completed", "closed"]);

/** Zustand eines geschlossenen Tickets aus dem Status des Trackers; alles Unbekannte ist `open` */
export function stateFromNative(item: { name: string; category?: string | undefined } | undefined): ChildState {
  if (!item) return "open";
  const name = item.name.trim().toLowerCase();
  if (NOT_PLANNED.has(name)) return "closed-not-planned";
  if (item.category?.trim().toLowerCase() === "done" || COMPLETED.has(name)) return "closed-completed";
  return "open";
}

/** Teil-Ticket einer Zerlegung mit der zugehörigen Aufgabe (für die Kosten-Summe) */
export interface SplitPartInfo {
  index: number;
  title: string;
  externalId: string;
  taskId?: Id;
}

/** Sicht für Web-UI und API: nur freigegebene Zerlegungen („zerlegt“) */
export interface SplitView {
  planId: Id;
  approvedBy: string;
  approvedAt: string;
  /** `taskId`/`status`: Aufgabe zum Teil-Ticket, sobald es übernommen ist (Abgleich über die Ticketnummer von `externalId`) */
  parts: { index: number; title: string; dependsOn: number[]; externalId?: string; url?: string; taskId?: Id; status?: TaskStatus }[];
  /** Fortschritt der Teile (nur aus bereits geladenen Aufgaben, keine Tracker-Aufrufe) */
  progress: SplitProgress;
  /** alle Teil-Tickets angelegt, verknüpft und die Liste kommentiert */
  complete: boolean;
  error?: string;
}

/** `problem`: abgebrochen, abgelehnt oder fehlgeschlagen; diese zählen zu `open` und zusätzlich zu `problem` */
export interface SplitProgress {
  total: number;
  done: number;
  active: number;
  open: number;
  problem: number;
}

/** Noch nicht freigegebene Zerlegung (Plan wartet auf Entscheidung): Einzelheiten für die Freigabe in der Web-UI. Nur lesend. */
export interface PendingSplitView {
  planId: Id;
  reason: string;
  sharedContext?: string;
  parts: { index: number; title: string; goal: string; scope: string; acceptance: string; files: string[]; dependsOn: number[]; kind?: string }[];
}

/** Aufgabe zu einem Teil-Ticket (Abgleich über Projekt und Ticketnummer) */
export type SplitTaskLookup = (externalId: string, projectId: Id) => { id: Id; status: TaskStatus } | undefined;

const ACTIVE_STATES: ReadonlySet<TaskStatus> = new Set(["planning", "awaiting-approval", "approved", "queued", "running", "in-review"]);
const PROBLEM_STATES: ReadonlySet<TaskStatus> = new Set(["cancelled", "rejected", "failed"]);

/** Ticketnummer am Ende einer `externalId` (`owner/repo#12`, `#12`, `12`) */
export const ticketNumberOf = (externalId: string): string | undefined => /(\d+)\s*$/.exec(externalId)?.[1];

/** Was der Planer-Job wissen muss (Claim) */
export interface SplitClaim {
  maxChildren: number;
  /** Teil-Ticket (Tiefe 1): kein Angebot zur Zerlegung */
  child: boolean;
  /** Das Ticket trägt das Label `quine:epic` */
  epic: boolean;
}

export interface TaskSplitsDeps {
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Wirksamer `planning.split` */
  mode: (projectId: Id) => SplitMode;
  /** Wirksamer `planning.split.maxChildren` */
  maxChildren: (projectId: Id) => number;
  getTask: (id: Id) => Promise<Task | undefined>;
  getProject: (id: Id) => Promise<Project | undefined>;
  /** Tracker-Plugin des Projekts (`TrackerRegistry.get`) */
  tracker: (pluginName: string) => unknown;
  /** Tracker-Projekt (`owner/repo`) aus der Repo-URL; wirft, wenn es nicht abzuleiten ist */
  trackerProject: (project: Project) => string;
  audit: { record(input: AuditInput): Promise<void> };
  cache: CapabilityCache;
  /** Kommentar ins Ticket der Aufgabe, einmal je Schlüssel (`Intake.postComment`); kommt nachgereicht, weil die Annahme später entsteht */
  postComment?: (taskId: Id, key: string, body: string) => Promise<void>;
  /** Wirksamer `planning.split.closeParent` (Standard aus) */
  closeParent?: (projectId: Id) => boolean;
  /** Wirksamer `usage.splitSummary` (Standard aus) */
  costSummary?: (projectId: Id) => boolean;
  /** Aufgabe des Projekts zu einem Ticket (Teil-Aufgabe über `externalId`) */
  findTaskByExternalId?: (projectId: Id, externalId: string) => Promise<Task | undefined>;
  /** Bringt die Eltern-Aufgabe über den Workflow nach `done` (Ereignis `merged`); tut nichts, wenn der Übergang nicht erlaubt ist */
  closeTask?: (taskId: Id, reason: string) => Promise<void>;
  /** Schreibt die Kosten-Summe ins Eltern-Ticket (`UsageSummary`), einmal; kommt nachgereicht */
  postCosts?: (taskId: Id) => Promise<void>;
}

const message = (error: unknown): string => ((error instanceof Error ? error.message : String(error)).split("\n", 1)[0] ?? "").slice(0, 300);
const statusOf = (error: unknown): number | undefined => (typeof error === "object" && error !== null && typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : undefined);

export class TaskSplits {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private creating: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private postComment: TaskSplitsDeps["postComment"];
  private postCosts: TaskSplitsDeps["postCosts"];
  private reconciling: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: TaskSplitsDeps) {
    this.file = join(deps.dataDir, "task-split.json");
    this.postComment = deps.postComment;
    this.postCosts = deps.postCosts;
  }

  setPostCosts(fn: TaskSplitsDeps["postCosts"]): void {
    this.postCosts = fn;
  }

  setPostComment(fn: TaskSplitsDeps["postComment"]): void {
    this.postComment = fn;
  }

  mode(projectId: Id): SplitMode {
    return this.deps.mode(projectId);
  }

  maxChildren(projectId: Id): number {
    return Math.min(MAX_PARTS, Math.max(MIN_PARTS, this.deps.maxChildren(projectId)));
  }

  // ---- Fähigkeit -------------------------------------------------------------

  /**
   * Kann der Tracker des Projekts Teil-Tickets anlegen (Tickets anlegen, Sub-Issues, Blocker)? `reason` nennt sonst, was fehlt
   * (Text für die Meldung beim Einschalten der Einstellung).
   */
  async capability(project: Project): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!project.trackerPlugin) return { ok: false, reason: "Das Projekt hat kein Ticketsystem." };
    const provider = this.deps.tracker(project.trackerPlugin);
    if (provider === undefined) return { ok: false, reason: "Das Tracker-Plugin des Projekts ist nicht geladen." };
    if (!hasTrackerMethod(provider, "createIssue") || !hasTrackerMethod(provider, "addSubIssue") || !hasTrackerMethod(provider, "addBlocker")) {
      return { ok: false, reason: "Das Ticketsystem kann keine Teil-Tickets anlegen (createIssue, addSubIssue und addBlocker fehlen)." };
    }
    let trackerProject: string;
    try {
      trackerProject = this.deps.trackerProject(project);
    } catch (error) {
      return { ok: false, reason: message(error) };
    }
    const caps = await this.deps.cache.get(provider, project.trackerPlugin, trackerProject);
    if (!caps.createIssue || !caps.subIssues || !caps.blockers) {
      return { ok: false, reason: "Das Ticketsystem bietet für dieses Projekt nicht alles an, was Teil-Tickets brauchen (Tickets anlegen, Sub-Issues, Blocker)." };
    }
    return { ok: true };
  }

  /** Beim Speichern von `planning.split = suggest`: wirft eine Meldung, wenn der Tracker es nicht kann */
  async assertCanEnable(project: Project): Promise<void> {
    const result = await this.capability(project);
    if (!result.ok) throw new ApiError(400, "invalid_settings", `planning.split lässt sich nicht einschalten: ${result.reason}`);
  }

  /**
   * Angebot im Planer-Job: nur mit `planning.split = suggest`, einer Aufgabe aus dem Tracker und einem Tracker, der es kann (Fähigkeit
   * zur Laufzeit erneut geprüft, sie kann später fehlen). Sonst `undefined`: Der Planer plant wie bisher.
   */
  async claimFor(task: Task, project: Project): Promise<SplitClaim | undefined> {
    if (this.mode(project.id) !== "suggest" || task.source.kind !== "tracker" || task.source.externalId === undefined) return undefined;
    const capable = await this.capability(project).catch(() => ({ ok: false as const, reason: "" }));
    if (!capable.ok) {
      this.deps.log.warn("planning.split ist an, aber der Tracker kann es nicht: normaler Plan", { projectId: project.id, reason: capable.reason });
      return undefined;
    }
    const note = (await this.load()).tasks[task.id];
    return { maxChildren: this.maxChildren(project.id), child: note?.child !== undefined, epic: note?.epic === true };
  }

  // ---- Zustand ---------------------------------------------------------------

  /** Die Aufgabe kommt aus einem Ticket: Teil-Ticket (Marker im Text) und Label `quine:epic` merken. Wirft nie. */
  async noteIntake(taskId: Id, issue: { body?: string | undefined; labels?: readonly string[] | undefined }): Promise<void> {
    try {
      const child = parseChildMarker(issue.body ?? "");
      const epic = (issue.labels ?? []).some((l) => l.toLowerCase() === EPIC_LABEL);
      if (child === undefined && !epic) return;
      await this.mutate((s) => {
        s.tasks[taskId] = { ...(child ? { child } : {}), ...(epic ? { epic: true } : {}) };
      });
    } catch (error) {
      this.deps.log.warn("task-split.json: Merker zum Ticket konnte nicht gespeichert werden", { taskId, message: message(error) });
    }
  }

  async isChild(taskId: Id): Promise<boolean> {
    return (await this.load()).tasks[taskId]?.child !== undefined;
  }

  /**
   * Ist das Ticket ein Teil-Ticket, das der Server selbst angelegt hat? Maßgeblich ist allein der Merker in `task-split.json`
   * (`own`), nie der Marker im Text. `pending`: Der Text trägt einen Marker (mit `plan=`) zu einem freigegebenen Plan dieses
   * Eltern-Tickets, das Teil-Ticket ist aber noch nicht gemerkt (Rennen zwischen `createIssue` und dem Speichern). Alles andere,
   * auch ein Marker mit unbekanntem Eltern-Ticket oder Plan, ist `none` und durchläuft den Annahme-Check.
   */
  async classifyChild(externalId: string, body: string | undefined): Promise<{ kind: "own"; parent: string } | { kind: "pending" } | { kind: "none" }> {
    const plans = (await this.load()).plans;
    for (const e of Object.values(plans)) {
      if (e.approvedBy === undefined) continue;
      if (!Object.values(e.children).some((c) => c.externalId === externalId)) continue;
      const parent = (await this.deps.getTask(e.taskId))?.source.externalId;
      return parent === undefined ? { kind: "none" } : { kind: "own", parent };
    }
    const m = CHILD_MARKER_PLAN.exec(body ?? "");
    if (!m) return { kind: "none" };
    const [, parent, planId, index] = m as unknown as [string, string, string, string];
    const entry = plans[planId];
    if (!entry || entry.approvedBy === undefined || entry.children[String(Number(index))] !== undefined) return { kind: "none" };
    if (Number(index) < 1 || Number(index) > entry.split.parts.length) return { kind: "none" };
    const parentTask = await this.deps.getTask(entry.taskId);
    return parentTask?.source.externalId === parent ? { kind: "pending" } : { kind: "none" };
  }

  /** Eltern-Ticket und Nummer, wenn die Aufgabe ein Teil-Ticket ist */
  async childOf(taskId: Id): Promise<{ parent: string; index: number } | undefined> {
    const child = (await this.load()).tasks[taskId]?.child;
    return child === undefined ? undefined : { ...child };
  }

  /** Legt die Zerlegung zum Plan ab (vor dem Commit des Plans; ein verwaister Eintrag schadet nicht). */
  async record(taskId: Id, projectId: Id, planId: Id, split: Split): Promise<void> {
    await this.mutate((s) => {
      s.plans[planId] = { taskId, projectId, split: split as unknown as Entry["split"], createdAt: this.deps.now().toISOString(), children: {}, started: [], listed: false, costPosted: false };
    });
  }

  /** Hat der Plan eine Zerlegung? (Zerlegungen werden nie automatisch freigegeben.) */
  async has(planId: Id): Promise<boolean> {
    return (await this.load()).plans[planId] !== undefined;
  }

  async splitOf(planId: Id): Promise<Split | undefined> {
    const entry = (await this.load()).plans[planId];
    return entry === undefined ? undefined : structuredClone(entry.split) as unknown as Split;
  }

  /** Der Scheduler baut nicht, wenn der freigegebene Plan eine Zerlegung ist („zerlegt“) */
  async isSplitPlan(planId: Id): Promise<boolean> {
    return (await this.has(planId));
  }

  /** Sicht der freigegebenen Zerlegung der Aufgabe (die jüngste), sonst `undefined` */
  async viewOf(taskId: Id, lookup?: SplitTaskLookup): Promise<SplitView | undefined> {
    const entries = Object.entries((await this.load()).plans).filter(([, e]) => e.taskId === taskId && e.approvedBy !== undefined);
    const latest = entries.sort(([, a], [, b]) => (a.approvedAt ?? "").localeCompare(b.approvedAt ?? "")).at(-1);
    if (!latest) return undefined;
    const [planId, e] = latest;
    const parts = e.split.parts.map((p, i) => {
      const child = e.children[String(i + 1)];
      const task = child ? lookup?.(child.externalId, e.projectId) : undefined;
      return { index: i + 1, title: p.title, dependsOn: [...p.dependsOn], ...(child ? { externalId: child.externalId, url: child.url } : {}), ...(task ? { taskId: task.id, status: task.status } : {}) };
    });
    const progress: SplitProgress = { total: parts.length, done: 0, active: 0, open: 0, problem: 0 };
    for (const p of parts) {
      if (p.status === "done") progress.done++;
      else if (p.status !== undefined && ACTIVE_STATES.has(p.status)) progress.active++;
      else {
        progress.open++;
        if (p.status !== undefined && PROBLEM_STATES.has(p.status)) progress.problem++;
      }
    }
    return { planId, approvedBy: e.approvedBy as string, approvedAt: e.approvedAt as string, parts, progress, complete: this.isComplete(e), ...(e.error === undefined ? {} : { error: e.error }) };
  }

  /** Hat die Aufgabe eine freigegebene Zerlegung? (billig, für die Listenansicht) */
  async hasApproved(taskId: Id): Promise<boolean> {
    return Object.values((await this.load()).plans).some((e) => e.taskId === taskId && e.approvedBy !== undefined);
  }

  /** Die noch nicht freigegebene Zerlegung zum Plan, sonst `undefined` (auch nach Freigabe). Fremdtext ist beim Speichern entschärft. */
  async pendingOf(planId: Id): Promise<PendingSplitView | undefined> {
    const e = (await this.load()).plans[planId];
    if (e === undefined || e.approvedBy !== undefined) return undefined;
    const split = e.split as unknown as Split;
    return {
      planId,
      reason: split.reason,
      ...(split.sharedContext ? { sharedContext: split.sharedContext } : {}),
      parts: split.parts.map((p, i) => ({ index: i + 1, title: p.title, goal: p.goal, scope: p.scope, acceptance: p.acceptance, files: [...p.files], dependsOn: [...p.dependsOn], ...(p.kind === undefined ? {} : { kind: p.kind }) })),
    };
  }

  private isComplete(e: Entry): boolean {
    const parts = e.split.parts;
    return e.listed && parts.every((p, i) => {
      const c = e.children[String(i + 1)];
      return c?.linked === true && p.dependsOn.every((d) => c.blockers.includes(d));
    });
  }

  // ---- Freigabe und Anlegen ----------------------------------------------------

  /**
   * Der Plan wurde freigegeben (nach dem Commit): Bei einer Zerlegung wird sie als freigegeben vermerkt (Audit `plan.split`) und die
   * Teil-Tickets werden angelegt. Fehler werden geloggt und stehen im Eintrag; `resume` (Neustart) und ein erneuter Aufruf holen nach.
   * Wirft nie. Gibt zurück, ob der Plan eine Zerlegung war.
   */
  async approved(plan: Pick<Plan, "id" | "taskId">, by: string): Promise<boolean> {
    try {
      const entry = (await this.load()).plans[plan.id];
      if (!entry) return false;
      if (entry.approvedBy === undefined) {
        const stamp = this.deps.now().toISOString();
        await this.mutate((s) => {
          const own = s.plans[plan.id];
          if (own && own.approvedBy === undefined) {
            own.approvedBy = by;
            own.approvedAt = stamp;
          }
        });
        await this.deps.audit.record({
          actor: SYSTEM_AUDIT_ACTOR,
          action: "plan.split",
          projectId: entry.projectId,
          target: { type: "plan", id: plan.id },
          result: "ok",
          detail: `Zerlegung freigegeben durch ${sanitizeLine(by, 100)}, ${entry.split.parts.length} Teil-Tickets`,
        });
      }
      await this.createChildren(plan.id).catch((error: unknown) => this.deps.log.warn("Teil-Tickets konnten nicht (vollständig) angelegt werden", { planId: plan.id, message: message(error) }));
      return true;
    } catch (error) {
      this.deps.log.warn("Zerlegung konnte nach der Freigabe nicht verarbeitet werden", { planId: plan.id, message: message(error) });
      return true;
    }
  }

  /** Nach einem Neustart: freigegebene, aber unvollständige Zerlegungen weiter anlegen */
  async resume(): Promise<void> {
    for (const [planId, e] of Object.entries((await this.load()).plans)) {
      if (e.approvedBy !== undefined && !this.isComplete(e)) {
        await this.createChildren(planId).catch((error: unknown) => this.deps.log.warn("Teil-Tickets konnten nach dem Neustart nicht angelegt werden", { planId, message: message(error) }));
      }
    }
    await this.reconcileAll();
  }

  // ---- Eltern-Ticket schließen (Baustein C) ------------------------------------

  /** Gleicht alle freigegebenen, vollständigen Zerlegungen ab (Nachlauf alle 5 Minuten und nach dem Neustart). Wirft nie. */
  async reconcileAll(): Promise<void> {
    for (const [planId, e] of Object.entries((await this.load()).plans)) {
      if (e.approvedBy !== undefined && e.closed?.kind !== "completed") await this.reconcileParent(planId);
    }
  }

  /** Ereignis `task.status` einer Aufgabe: Ist es ein Teil-Ticket, wird die Zerlegung des Eltern-Tickets abgeglichen. Wirft nie. */
  async onTaskStatus(taskId: Id): Promise<void> {
    try {
      const state = await this.load();
      const child = state.tasks[taskId]?.child;
      if (child === undefined) return;
      for (const [planId, e] of Object.entries(state.plans)) {
        if (e.approvedBy === undefined || e.closed?.kind === "completed") continue;
        const parent = (await this.deps.getTask(e.taskId))?.source.externalId;
        if (parent === child.parent) await this.reconcileParent(planId);
      }
    } catch (error) {
      this.deps.log.warn("Teil-Ticket: Abgleich des Eltern-Tickets fehlgeschlagen", { taskId, message: message(error) });
    }
  }

  /**
   * Schließt das Eltern-Ticket, wenn alle Teil-Tickets gemergt oder geschlossen sind (`planning.split.closeParent = on`), und schreibt die
   * Kosten-Summe (`usage.splitSummary = on`). Ist ein Teil-Ticket „Not planned“, bleibt das Eltern-Ticket offen (ein Kommentar, einmal).
   * Maßgeblich sind nur die Teil-Tickets im Merker des Servers, nie ein Marker im Text. Idempotent; wirft nie, Fehler werden geloggt
   * und der nächste Nachlauf versucht es erneut.
   */
  reconcileParent(planId: Id): Promise<void> {
    const run = this.reconciling.then(() => this.doReconcile(planId)).catch((error: unknown) => this.deps.log.warn("Eltern-Ticket der Zerlegung konnte nicht abgeglichen werden", { planId, message: message(error) }));
    this.reconciling = run;
    return run;
  }

  /** Teil-Tickets der jüngsten freigegebenen, vollständigen Zerlegung der Aufgabe (für die Kosten-Summe) */
  async partsOf(taskId: Id): Promise<SplitPartInfo[] | undefined> {
    const entries = Object.values((await this.load()).plans).filter((e) => e.taskId === taskId && e.approvedBy !== undefined && this.isComplete(e));
    const latest = entries.sort((a, b) => (a.approvedAt ?? "").localeCompare(b.approvedAt ?? "")).at(-1);
    if (!latest) return undefined;
    const parts: SplitPartInfo[] = [];
    for (let n = 1; n <= latest.split.parts.length; n++) {
      const child = latest.children[String(n)];
      if (!child) return undefined;
      const task = await this.deps.findTaskByExternalId?.(latest.projectId, child.externalId);
      parts.push({ index: n, title: (latest.split as unknown as Split).parts[n - 1]?.title ?? "", externalId: child.externalId, ...(task ? { taskId: task.id } : {}) });
    }
    return parts;
  }

  private async childStates(entry: Entry, project: Project | undefined): Promise<(ChildState | undefined)[]> {
    const total = entry.split.parts.length;
    const states: (ChildState | undefined)[] = [];
    let tracker: ReturnType<typeof auditedTrackerExtensions> | undefined;
    for (let n = 1; n <= total; n++) {
      const child = entry.children[String(n)];
      if (!child) {
        states.push(undefined);
        break;
      }
      const task = await this.deps.findTaskByExternalId?.(entry.projectId, child.externalId);
      let state: ChildState = task?.status === "done" ? "merged" : "open";
      if (state === "open" && project?.trackerPlugin) {
        const provider = this.deps.tracker(project.trackerPlugin);
        if (provider !== undefined && hasTrackerMethod(provider, "getNativeStatus")) {
          tracker ??= auditedTrackerExtensions(provider, { audit: this.deps.audit, projectId: project.id, actor: SYSTEM_AUDIT_ACTOR, pluginId: project.trackerPlugin, cache: this.deps.cache });
          const native = await tracker.getNativeStatus(this.deps.trackerProject(project), child.externalId);
          state = native.status === "ok" ? stateFromNative(native.value) : "open";
        }
      }
      states.push(state);
      if (state === "open") break; // der Rest ist für das Ergebnis egal
    }
    return states;
  }

  private async doReconcile(planId: Id): Promise<void> {
    const entry = (await this.load()).plans[planId];
    if (!entry || entry.approvedBy === undefined || entry.closed?.kind === "completed" || !this.isComplete(entry)) return;
    const close = this.deps.closeParent?.(entry.projectId) === true;
    const costs = this.deps.costSummary?.(entry.projectId) === true;
    if (!close && !costs) return;
    const task = await this.deps.getTask(entry.taskId);
    const project = task && (await this.deps.getProject(task.projectId));
    const parent = task?.source.externalId;
    if (!task || !project || parent === undefined) return;
    const outcome = evaluateChildren(true, entry.split.parts.length, await this.childStates(entry, project));
    if (outcome === "waiting") return;
    if (costs && !entry.costPosted && this.postCosts) {
      await this.postCosts(entry.taskId);
      await this.mutate((s) => {
        const own = s.plans[planId];
        if (own) own.costPosted = true;
      });
    }
    if (!close) return;
    if (outcome === "not-planned-open") {
      if (entry.closed?.kind === "not-planned-open") return;
      if (this.postComment) {
        await this.postComment(entry.taskId, `split-open:${planId}`, withMarker(neutralize(`Alle Teil-Tickets von ${parent} sind erledigt oder geschlossen, mindestens eines wurde als „Not planned“ geschlossen. Quine lässt dieses Ticket offen: Ein Mensch entscheidet, ob es geschlossen wird.`), "split-open", entry.taskId, planId));
      }
      await this.mutate((s) => {
        const own = s.plans[planId];
        if (own && own.closed === undefined) own.closed = { at: this.deps.now().toISOString(), kind: "not-planned-open" };
      });
      return;
    }
    // completed: erst den Tracker, dann die Aufgabe; scheitert einer, wiederholt der nächste Nachlauf beides (beides ist wiederholbar)
    const provider = project.trackerPlugin ? this.deps.tracker(project.trackerPlugin) : undefined;
    const setStatus = (provider as { setStatus?: unknown } | undefined)?.setStatus;
    if (typeof setStatus !== "function") {
      this.deps.log.warn("Eltern-Ticket nicht geschlossen: der Tracker kann keinen Status setzen", { planId });
      return;
    }
    await (setStatus as (id: string, status: string) => Promise<void>).call(provider, parent, "done");
    await this.deps.closeTask?.(entry.taskId, "Alle Teil-Tickets sind erledigt");
    const changed = await this.mutate((s) => {
      const own = s.plans[planId];
      if (!own || own.closed?.kind === "completed") return false;
      own.closed = { at: this.deps.now().toISOString(), kind: "completed" };
      return true;
    });
    if (!changed) return;
    await this.deps.audit.record({
      actor: SYSTEM_AUDIT_ACTOR,
      action: "plan.split.close",
      projectId: entry.projectId,
      target: { type: "plan", id: planId },
      result: "ok",
      detail: `Eltern-Ticket geschlossen, ${entry.split.parts.length} Teil-Tickets erledigt`,
    });
    if (this.postComment) {
      await this.postComment(entry.taskId, `split-closed:${planId}`, withMarker(neutralize(`Alle ${entry.split.parts.length} Teil-Tickets von ${parent} sind gemergt oder geschlossen. Quine schließt dieses Ticket als erledigt.`), "split-closed", entry.taskId, planId));
    }
  }

  /** Legt fehlende Teil-Tickets, Verknüpfungen und den Kommentar an; nacheinander (höchstens ein Lauf zugleich). Wirft bei einem Fehler des Trackers. */
  createChildren(planId: Id): Promise<void> {
    const run = this.creating.then(() => this.doCreate(planId));
    this.creating = run.catch(() => undefined);
    return run;
  }

  private async fail(planId: Id, text: string): Promise<void> {
    await this.mutate((s) => {
      const own = s.plans[planId];
      if (own) own.error = text.slice(0, 300);
    });
  }

  private async doCreate(planId: Id): Promise<void> {
    const entry = (await this.load()).plans[planId];
    if (!entry || entry.approvedBy === undefined || this.isComplete(entry)) return;
    const task = await this.deps.getTask(entry.taskId);
    const project = task && (await this.deps.getProject(task.projectId));
    const parent = task?.source.externalId;
    if (!task || !project || parent === undefined || !project.trackerPlugin) return this.fail(planId, "Das Eltern-Ticket oder das Ticketsystem fehlt");
    const capable = await this.capability(project);
    if (!capable.ok) {
      this.deps.log.warn("Teil-Tickets nicht angelegt: Fähigkeit des Trackers fehlt", { planId, reason: capable.reason });
      return this.fail(planId, capable.reason);
    }
    const provider = this.deps.tracker(project.trackerPlugin);
    const tracker = auditedTrackerExtensions(provider, {
      audit: this.deps.audit,
      projectId: project.id,
      actor: SYSTEM_AUDIT_ACTOR,
      pluginId: project.trackerPlugin,
      cache: this.deps.cache,
      allowedLabels: [project.intakeLabel],
      detailNote: `Zerlegung freigegeben durch ${entry.approvedBy}`,
    });
    const trackerProject = this.deps.trackerProject(project);
    const split = entry.split as unknown as Split;
    const total = split.parts.length;
    const unsupported = (reason: string): Promise<void> => this.fail(planId, reason);

    try {
      let milestone: string | undefined;
      if (hasTrackerMethod(provider, "getMilestone")) {
        milestone = await provider.getMilestone(parent).catch((error: unknown) => {
          this.deps.log.info("Meilenstein des Eltern-Tickets nicht lesbar, die Teil-Tickets entstehen ohne", { planId, message: message(error) });
          return undefined;
        });
      }
      const labels = [project.intakeLabel, ...(task.priority >= 0 && task.priority <= 3 ? [`quine-prio:${task.priority}`] : [])];

      // 1. Teil-Tickets anlegen (oder über den Marker wiederfinden)
      for (let n = 1; n <= total; n++) {
        if ((await this.load()).plans[planId]?.children[String(n)]) continue;
        const marker = childMarker(parent, n, planId);
        const part = split.parts[n - 1] as SplitPart;
        let found: { externalId: string; url: string } | undefined;
        // Nur nach einem eigenen, unterbrochenen createIssue suchen (Wiederholung): Ein Marker im Text allein beweist nichts
        // (no-marker-only-trust); das Plugin liefert außerdem nur Tickets des eigenen Kontos.
        if ((await this.load()).plans[planId]?.started.includes(n)) {
          const search = await tracker.findIssueByMarker(trackerProject, marker);
          if (search.status === "ok") found = search.value;
        }
        if (found === undefined) {
          await this.mutate((s) => {
            const own = s.plans[planId];
            if (own && !own.started.includes(n)) own.started.push(n);
          });
          const created = await tracker.createIssue(trackerProject, {
            title: part.title,
            body: childBody(split, n, parent),
            labels,
            marker,
            ...(milestone === undefined ? {} : { milestone }),
            ...(part.kind === undefined ? {} : { type: part.kind }),
          });
          if (created.status === "unsupported") return unsupported(created.reason);
          found = created.value;
        }
        const ticket = found;
        await this.mutate((s) => {
          const own = s.plans[planId];
          if (own && own.children[String(n)] === undefined) own.children[String(n)] = { externalId: ticket.externalId, url: ticket.url, linked: false, blockers: [] };
        });
      }

      // 2. Sub-Issues des Eltern-Tickets
      for (let n = 1; n <= total; n++) {
        const child = (await this.load()).plans[planId]?.children[String(n)];
        if (!child || child.linked) continue;
        try {
          const linked = await tracker.addSubIssue(trackerProject, parent, child.externalId);
          if (linked.status === "unsupported") return unsupported(linked.reason);
        } catch (error) {
          // Schon verknüpft (Wiederholung nach einem Abbruch zwischen Eintrag und Merker): gilt als erledigt
          if (statusOf(error) !== 422) throw error;
          this.deps.log.info("Sub-Issue war schon verknüpft", { planId, child: child.externalId });
        }
        await this.mutate((s) => {
          const own = s.plans[planId]?.children[String(n)];
          if (own) own.linked = true;
        });
      }

      // 3. Blocker untereinander
      for (let n = 1; n <= total; n++) {
        for (const d of (split.parts[n - 1] as SplitPart).dependsOn) {
          const state = (await this.load()).plans[planId];
          const child = state?.children[String(n)];
          const blocker = state?.children[String(d)];
          if (!child || !blocker || child.blockers.includes(d)) continue;
          try {
            const result = await tracker.addBlocker(trackerProject, child.externalId, blocker.externalId);
            if (result.status === "unsupported") return unsupported(result.reason);
          } catch (error) {
            if (statusOf(error) !== 422) throw error;
            this.deps.log.info("Blocker war schon eingetragen", { planId, child: child.externalId });
          }
          await this.mutate((s) => {
            const own = s.plans[planId]?.children[String(n)];
            if (own && !own.blockers.includes(d)) own.blockers.push(d);
          });
        }
      }

      // 4. Kommentar mit der Liste am Eltern-Ticket (einmal; der Schlüssel schützt auch vor einer Wiederholung nach einem Neustart)
      if (this.postComment) {
        const state = (await this.load()).plans[planId] as Entry;
        await this.postComment(entry.taskId, `split-list:${planId}`, listComment(split, state, parent, entry.taskId, planId));
      }
      await this.mutate((s) => {
        const own = s.plans[planId];
        if (own) {
          own.listed = true;
          delete own.error;
        }
      });
    } catch (error) {
      await this.fail(planId, message(error)).catch(() => undefined);
      throw error;
    }
  }

  // ---- Datei -------------------------------------------------------------------

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("task-split.json konnte nicht gelesen werden; es gilt: keine Zerlegung", { message: message(error) });
      return { plans: {}, tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("task-split.json ist beschädigt und wird ignoriert; es gilt: keine Zerlegung", { message: message(error) });
      return { plans: {}, tasks: {} };
    }
  }

  /** Ändert eine Kopie, schreibt sie atomar und übernimmt sie erst dann (Muster `PlanReviews.mutate`) */
  private mutate<R extends boolean | void>(fn: (state: State) => R): Promise<R> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      const result = fn(next);
      if (result === false) return result;
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
      return result;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

/** Kommentar am Eltern-Ticket: die Liste der Teil-Tickets mit Links und Abhängigkeiten */
export function listComment(split: Split, entry: Pick<Entry, "children">, parent: string, taskId: Id, planId: Id): string {
  const lines = [`Dieses Ticket wurde in ${split.parts.length} Teil-Tickets zerlegt und wird selbst nicht gebaut (${neutralize(parent)}):`, ""];
  split.parts.forEach((p, i) => {
    const child = entry.children[String(i + 1)];
    const link = child ? ` – ${child.externalId} (${child.url})` : "";
    lines.push(`${i + 1}. ${p.title}${link}${p.dependsOn.length > 0 ? ` – baut auf Teil ${p.dependsOn.join(", ")} auf` : ""}`);
  });
  lines.push("", "Die Teil-Tickets laufen normal durch Planung und Freigabe.");
  return withMarker(neutralize(lines.join("\n")), "split-list", taskId, planId);
}
