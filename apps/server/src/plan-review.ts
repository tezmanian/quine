import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AutomationLevel, Id, Logger, Project } from "@quine/plugin-sdk";
import { findingLine, findingSchema, MAX_FINDINGS, MAX_NOTICE, type Finding } from "./review-agent.js";
import { globToRegExp, matchesAny, parseGlobs } from "./glob.js";
import type { BoolSettingDef, IntSettingDef, SettingsService, StringSettingDef } from "./settings.js";
import { REGISTRY } from "./settings.js";
import { neutralize } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import type { TaskWorkflow } from "./workflow.js";

/**
 * Planung mit Prüfern (Entscheidung 0029, Baustein C). Nach dem Plan des Hauptplaners bewerten 0–3 Prüfer den Plan einzeln und nur
 * lesend (Phase `plan-review`, je Prüfer ein Job). Angenommen ist der Plan nur, wenn **jeder** Prüfer mindestens `planning.threshold`
 * erreicht und **keiner** einen wichtigen Befund oder `requiresHuman` meldet. Sonst überarbeitet der Planer den Plan (höchstens
 * `planning.maxRounds` Mal) und die Prüfer bewerten neu. Danach geht die Aufgabe nach `awaiting-approval`; bei Annahme und
 * eingeschalteter automatischer Freigabe der Stufe gibt `system` frei.
 *
 * Im Zweifel entscheidet ein Mensch: Plan ohne Dateiliste, Treffer auf `planning.alwaysHuman`, `requiresHuman`, ein gescheiterter
 * oder ungültiger Prüfer-Lauf (zählt als nicht bestanden, ohne dass er allein eine weitere Runde auslöst).
 *
 * Zustand je Aufgabe in `<dataDir>/plan-review.json` (atomar geschrieben; nur der Server schreibt). Reihenfolge gegen Doppeltes: erst
 * der Merker (Prüfer aus `queued` nach `running`), dann die Aktion. Eine Runde ist fertig, wenn weder `queued` noch `running` Prüfer
 * enthalten; die Entscheidung ist idempotent (`tryApply`) und wird nach einem Neustart des Servers aus `recover()` nachgeholt. Die Datei
 * wird beim Export nicht mitgenommen (siehe SPEC.md): Nach einem Import fehlen die Bewertungen; Aufgaben in `planning` planen neu.
 */

/** Standard-Schwerpunkte, wenn das Repo keine Prüfer-Dateien hat (die Zuordnung zur Nummer macht der Worker) */
export const DEFAULT_FOCI = ["Sicherheit", "Umfang und Tests", "Architektur"] as const;

export const MAX_REASON_TEXT = 500;
const MAX_SHOWN_FINDINGS = 10;

/** `planReview` im Ergebnis eines plan-review-Jobs; ohne `score` gilt der Lauf als nicht bestanden (Hinweis in `notice`). */
export const planReviewResultSchema = z
  .object({
    score: z.number().int().min(0).max(100).optional(),
    findings: z.array(findingSchema).max(MAX_FINDINGS).optional(),
    requiresHuman: z.boolean().optional(),
    reason: z.string().max(MAX_REASON_TEXT).optional(),
    notice: z.string().max(MAX_NOTICE).optional(),
  })
  .strict();
export type PlanReviewResult = z.infer<typeof planReviewResultSchema>;

const entrySchema = z.object({
  round: z.number().int().min(1),
  critic: z.number().int().min(1),
  planId: z.string(),
  runId: z.string().optional(),
  score: z.number().int().min(0).max(100).optional(),
  findings: z.array(findingSchema).default([]),
  requiresHuman: z.boolean().default(false),
  reason: z.string().optional(),
  notice: z.string().optional(),
  at: z.string(),
});
export type PlanReviewEntry = z.infer<typeof entrySchema>;

const taskStateSchema = z.object({
  planId: z.string(),
  status: z.enum(["reviewing", "revising", "done"]),
  round: z.number().int().min(1),
  critics: z.number().int().min(1),
  /** Überarbeitungen, die erlaubt sind (`planning.maxRounds` bei Beginn) */
  maxRevisions: z.number().int().min(0),
  threshold: z.number().int().min(0).max(100),
  queued: z.array(z.number().int()).default([]),
  running: z.array(z.number().int()).default([]),
  outcome: z.enum(["accepted", "auto-approved", "human"]).optional(),
  humanReasons: z.array(z.string()).default([]),
  reviews: z.array(entrySchema).default([]),
});
type TaskState = z.infer<typeof taskStateSchema>;
const stateSchema = z.object({ tasks: z.record(taskStateSchema).default({}) });
type State = z.infer<typeof stateSchema>;

/** Sicht für API, Web-UI und Ticket-Kommentar */
export interface PlanReviewView {
  planId: Id;
  status: TaskState["status"];
  round: number;
  /** höchste Rundenzahl = `planning.maxRounds` + 1 */
  maxRounds: number;
  critics: number;
  threshold: number;
  outcome?: NonNullable<TaskState["outcome"]>;
  humanReasons: string[];
  reviews: PlanReviewEntry[];
}

// ---------------------------------------------------------------------------
// Reine Funktionen
// ---------------------------------------------------------------------------

/** Prüfer-Nummern 1..n */
export const criticNumbers = (critics: number): number[] => Array.from({ length: Math.max(0, critics) }, (_, i) => i + 1);

const hasImportant = (r: Pick<PlanReviewEntry, "findings">): boolean => r.findings.some((f) => f.severity === "important");

/** Hat dieser Prüfer bestanden? Fehlender Score = nicht bestanden. */
export function passed(entry: PlanReviewEntry | undefined, threshold: number): boolean {
  return entry !== undefined && entry.score !== undefined && entry.score >= threshold && !hasImportant(entry) && !entry.requiresHuman;
}

/** Je Prüfer 1..critics gibt es in der Runde genau einen Eintrag (der jüngste zählt). */
function roundEntries(reviews: readonly PlanReviewEntry[], round: number, critics: number): (PlanReviewEntry | undefined)[] {
  return criticNumbers(critics).map((n) => [...reviews].reverse().find((r) => r.round === round && r.critic === n));
}

/** Annahme: jeder Prüfer ≥ Schwelle, kein wichtiger Befund, kein `requiresHuman`. Kein Durchschnitt. Ohne Prüfer nie angenommen. */
export function isAccepted(reviews: readonly PlanReviewEntry[], round: number, critics: number, threshold: number): boolean {
  if (critics < 1) return false;
  return roundEntries(reviews, round, critics).every((e) => passed(e, threshold));
}

/**
 * Lohnt eine Überarbeitung? Nur, wenn ein Prüfer mit gültiger Bewertung etwas zu bemängeln hat (Punkte unter der Schwelle oder ein
 * wichtiger Befund) und keiner `requiresHuman` meldet. Ein gescheiterter Prüfer-Lauf löst allein keine Runde aus.
 */
export function wantsRevision(reviews: readonly PlanReviewEntry[], round: number, critics: number, threshold: number): boolean {
  const entries = roundEntries(reviews, round, critics);
  if (entries.some((e) => e?.requiresHuman === true)) return false;
  return entries.some((e) => e !== undefined && e.score !== undefined && (e.score < threshold || hasImportant(e)));
}

const normalizeSlashes = (path: string): string => path.replaceAll("\\", "/");

/** Dateien des Plans, die auf `planning.alwaysHuman` passen (Sicherheitsgrenze: enger Abgleich aus `glob.ts`). */
export function alwaysHumanHits(files: readonly string[], globsText: string): string[] {
  const globs = parseGlobs(globsText).map(globToRegExp);
  if (globs.length === 0) return [];
  return files.filter((f) => matchesAny(globs, normalizeSlashes(f.trim())));
}

export interface AutoApproveInput {
  /** Stufe des Projekts */
  level: AutomationLevel;
  /** Aufgabe aus einem Ticketsystem: im Autopilot zählt sie als halbautomatisch (wie `TaskWorkflow`) */
  tracker: boolean;
  autopilotOn: boolean;
  semiAutoOn: boolean;
  accepted: boolean;
  files: readonly string[];
  alwaysHuman: string;
  /** Hinweise der Prüfer (`requiresHuman` mit Grund) */
  requiresHuman: readonly string[];
}

/** Stufe, nach der die automatische Freigabe geschaltet wird. */
export function approvalLevel(level: AutomationLevel, tracker: boolean): AutomationLevel {
  return tracker && level === "autopilot" ? "semi-auto" : level;
}

/**
 * Entscheidung über die automatische Freigabe. `approve` nur, wenn der Plan angenommen ist, der Schalter der Stufe an ist (Vorschlag:
 * nie), der Plan Dateien nennt und keine auf `alwaysHuman` passt und kein Prüfer einen Menschen verlangt. `reasons` nennt, warum ein
 * Mensch entscheiden muss (leer bei Freigabe oder wenn nur der Schalter aus ist).
 */
export function autoApproveDecision(input: AutoApproveInput): { approve: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (input.files.length === 0) reasons.push("Der Plan nennt keine Dateien (nicht prüfbar gegen „Immer von Menschen prüfen“).");
  const hits = alwaysHumanHits(input.files, input.alwaysHuman);
  if (hits.length > 0) reasons.push(`Der Plan betrifft Dateien aus „Immer von Menschen prüfen“: ${hits.slice(0, 5).join(", ")}${hits.length > 5 ? ", …" : ""}`);
  reasons.push(...input.requiresHuman);
  const level = approvalLevel(input.level, input.tracker);
  const switchOn = level === "autopilot" ? input.autopilotOn : level === "semi-auto" ? input.semiAutoOn : false;
  return { approve: input.accepted && switchOn && reasons.length === 0, reasons };
}

/** Fremder Text (Prüfer, Dateinamen) für eine Zeile: keine Backticks, keine Zeilenumbrüche, entschärft (`@`, HTML-Kommentare). */
const plain = (text: string, max: number): string => neutralize(text.replace(/[`\r\n]+/g, " ").trim()).slice(0, max);

/** Abschnitt „Bewertungen der Prüfer“ für den Plan-Kommentar; alles Fremde ist entschärft (wie `findingLine`). Leer ohne Bewertungen. */
export function reviewsSection(view: PlanReviewView | undefined): string {
  if (!view || view.reviews.length === 0) return "";
  const lines: string[] = [];
  const rounds = [...new Set(view.reviews.map((r) => r.round))].sort((a, b) => a - b);
  for (const round of rounds) {
    lines.push(`**Runde ${round}**`, "");
    for (const r of view.reviews.filter((e) => e.round === round).sort((a, b) => a.critic - b.critic)) {
      const score = r.score === undefined ? "nicht bewertet" : `${r.score} Punkte (Schwelle ${view.threshold})`;
      lines.push(`- Prüfer ${r.critic}: ${score}${r.requiresHuman ? ", Mensch nötig" : ""}`);
      if (r.requiresHuman && r.reason) lines.push(`  - Grund: ${plain(r.reason, MAX_REASON_TEXT)}`);
      if (r.notice) lines.push(`  - Hinweis: ${plain(r.notice, MAX_NOTICE)}`);
      const sorted = [...r.findings].sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important"));
      for (const f of sorted.slice(0, MAX_SHOWN_FINDINGS)) lines.push(`  ${findingLine(f)}`);
      if (sorted.length > MAX_SHOWN_FINDINGS) lines.push(`  - … und ${sorted.length - MAX_SHOWN_FINDINGS} weitere`);
    }
    lines.push("");
  }
  if (view.humanReasons.length > 0) lines.push("Mensch nötig, weil:", ...view.humanReasons.map((r) => `- ${plain(r, MAX_REASON_TEXT)}`), "");
  return lines.join("\n").trimEnd();
}

// ---------------------------------------------------------------------------
// Dienst
// ---------------------------------------------------------------------------

const def = <T extends IntSettingDef | BoolSettingDef | StringSettingDef>(key: string, type: T["type"]): T | undefined =>
  REGISTRY.find((e): e is T => e.key === key && e.type === type);
const CRITICS_DEF = def<IntSettingDef>("planning.critics", "int");
const THRESHOLD_DEF = def<IntSettingDef>("planning.threshold", "int");
const ROUNDS_DEF = def<IntSettingDef>("planning.maxRounds", "int");
const AUTOPILOT_DEF = def<BoolSettingDef>("planning.autoApprove.autopilot", "bool");
const SEMI_DEF = def<BoolSettingDef>("planning.autoApprove.semiAuto", "bool");
const HUMAN_DEF = def<StringSettingDef>("planning.alwaysHuman", "string");

export interface PlanReviewsDeps {
  uow: UnitOfWork;
  settings: Pick<SettingsService, "resolve">;
  workflow: TaskWorkflow;
  dataDir: string;
  now: () => Date;
  log: Logger;
}

/** Was der Scheduler für einen Prüfer-Job braucht */
export interface PendingCritic {
  planId: Id;
  critic: number;
  round: number;
}

/** Befunde der letzten Runde für die Überarbeitung (Claim eines plan-Jobs) */
export interface Revision {
  round: number;
  reviews: { critic: number; round: number; score?: number; findings: Finding[]; requiresHuman: boolean; reason?: string; notice?: string }[];
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

export class PlanReviews {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: PlanReviewsDeps) {
    this.file = join(deps.dataDir, "plan-review.json");
  }

  // ---- Einstellungen -------------------------------------------------------

  /** Wirksames `planning.critics` des Projekts (0 = aus). */
  critics(projectId: Id): number {
    return CRITICS_DEF ? this.deps.settings.resolve(CRITICS_DEF, projectId).value : 0;
  }

  // ---- Abfragen (Scheduler, Claim, API) --------------------------------------

  private async own(taskId: Id, planId: Id): Promise<TaskState | undefined> {
    await this.chain;
    const own = (await this.load()).tasks[taskId];
    return own?.planId === planId ? own : undefined;
  }

  /** Läuft die Prüfung des Plans (der Planer wartet)? */
  async isReviewing(taskId: Id, latestPlanId: Id): Promise<boolean> {
    return (await this.own(taskId, latestPlanId))?.status === "reviewing";
  }

  /** Der nächste Prüfer, für den noch ein Job zu vergeben ist (nur wenn nicht gerade einer läuft: nacheinander). */
  async pendingCritic(taskId: Id, latestPlanId: Id): Promise<PendingCritic | undefined> {
    const own = await this.own(taskId, latestPlanId);
    const critic = own?.status === "reviewing" ? own.queued[0] : undefined;
    return own && critic !== undefined ? { planId: own.planId, critic, round: own.round } : undefined;
  }

  /** Überarbeitung des Plans: die Befunde der letzten Runde, wenn der Plan in Überarbeitung ist. */
  async revisionFor(taskId: Id, latestPlanId: Id): Promise<Revision | undefined> {
    const own = await this.own(taskId, latestPlanId);
    if (own?.status !== "revising") return undefined;
    return {
      round: own.round,
      reviews: own.reviews.filter((r) => r.round === own.round).map((r) => ({ critic: r.critic, round: r.round, ...(r.score === undefined ? {} : { score: r.score }), findings: r.findings, requiresHuman: r.requiresHuman, ...(r.reason === undefined ? {} : { reason: r.reason }), ...(r.notice === undefined ? {} : { notice: r.notice }) })),
    };
  }

  /** Gehört der Prüfer-Job noch zur aktuellen Runde des aktuellen Plans? */
  async isCurrent(taskId: Id, latestPlanId: Id, c: { planId: Id; critic: number; round: number }): Promise<boolean> {
    const own = await this.own(taskId, latestPlanId);
    return own !== undefined && own.planId === c.planId && own.round === c.round && own.status === "reviewing" && (own.queued.includes(c.critic) || own.running.includes(c.critic));
  }

  /** Sicht für die API und den Kommentar; `undefined`, wenn die Aufgabe keine Prüfung hat. */
  async viewOf(taskId: Id): Promise<PlanReviewView | undefined> {
    await this.chain;
    const own = (await this.load()).tasks[taskId];
    if (!own) return undefined;
    return {
      planId: own.planId,
      status: own.status,
      round: own.round,
      maxRounds: own.maxRevisions + 1,
      critics: own.critics,
      threshold: own.threshold,
      ...(own.outcome === undefined ? {} : { outcome: own.outcome }),
      humanReasons: [...own.humanReasons],
      reviews: structuredClone(own.reviews),
    };
  }

  // ---- Ablauf ------------------------------------------------------------------

  /**
   * Ein Plan ist gespeichert: Die Prüfung beginnt (Runde 1) bzw. setzt nach einer Überarbeitung mit der nächsten Runde fort.
   * Läuft in der Transaktion des Plan-Jobs; scheitert sie, gehört der Zustand zu keinem Plan und wird ignoriert.
   */
  async begin(taskId: Id, planId: Id, project: Pick<Project, "id">): Promise<void> {
    const critics = this.critics(project.id);
    const threshold = THRESHOLD_DEF ? this.deps.settings.resolve(THRESHOLD_DEF, project.id).value : 85;
    const maxRevisions = ROUNDS_DEF ? this.deps.settings.resolve(ROUNDS_DEF, project.id).value : 1;
    await this.mutate((s) => {
      const old = s.tasks[taskId];
      const continuing = old?.status === "revising";
      s.tasks[taskId] = {
        planId,
        status: "reviewing",
        round: continuing ? old.round + 1 : 1,
        critics: continuing ? old.critics : critics,
        maxRevisions: continuing ? old.maxRevisions : maxRevisions,
        threshold: continuing ? old.threshold : threshold,
        queued: criticNumbers(continuing ? old.critics : critics),
        running: [],
        humanReasons: [],
        reviews: continuing ? old.reviews : [],
      };
    });
  }

  /** Ein Prüfer-Job ist vergeben (Merker): nicht noch einmal einstellen, auch nicht nach einem Fehlschlag. Idempotent. */
  async claimed(taskId: Id, c: { planId: Id; critic: number; round: number }): Promise<void> {
    const own = (await this.load()).tasks[taskId];
    if (!own || own.planId !== c.planId || own.round !== c.round || !own.queued.includes(c.critic)) return;
    await this.mutate((s) => {
      const t = s.tasks[taskId];
      if (!t || t.planId !== c.planId || t.round !== c.round) return;
      t.queued = t.queued.filter((n) => n !== c.critic);
      if (!t.running.includes(c.critic)) t.running.push(c.critic);
    });
  }

  /** Das Ergebnis eines Prüfer-Laufs (auch ein gescheiterter: `result` mit `notice`). Danach wird ggf. die Runde entschieden. */
  async complete(input: { taskId: Id; planId: Id; round: number; critic: number; runId: Id; result: PlanReviewResult }): Promise<void> {
    const { taskId, result } = input;
    const recorded = await this.mutate((s) => {
      const t = s.tasks[taskId];
      // Veraltet (anderer Plan oder andere Runde) oder schon eingetragen: nichts doppelt zählen.
      if (!t || t.planId !== input.planId || t.round !== input.round || t.status !== "reviewing") return false;
      if (t.reviews.some((r) => r.round === input.round && r.critic === input.critic)) return false;
      t.queued = t.queued.filter((n) => n !== input.critic);
      t.running = t.running.filter((n) => n !== input.critic);
      const requiresHuman = result.requiresHuman === true;
      t.reviews.push({
        round: input.round,
        critic: input.critic,
        planId: input.planId,
        runId: input.runId,
        ...(result.score === undefined ? {} : { score: result.score }),
        findings: result.findings ?? [],
        requiresHuman,
        ...(result.reason === undefined ? {} : { reason: result.reason }),
        ...(result.notice === undefined ? {} : { notice: result.notice }),
        at: this.deps.now().toISOString(),
      });
      return true;
    });
    if (recorded) await this.decide(taskId);
  }

  /** Der Prüfer-Lauf ist endgültig gescheitert: zählt als nicht bestanden, mit Hinweis. */
  async failed(input: { taskId: Id; planId: Id; round: number; critic: number; runId: Id; error: string }): Promise<void> {
    await this.complete({ ...input, result: { notice: `Der Prüfer-Lauf ist gescheitert: ${firstLine(input.error).slice(0, 300)}` } });
  }

  /** Die Aufgabe wurde abgebrochen o. Ä.: Zustand vergessen. */
  async drop(taskId: Id): Promise<void> {
    if (!(await this.load()).tasks[taskId]) return;
    await this.mutate((s) => {
      delete s.tasks[taskId];
    });
  }

  /** Nach einem Neustart: Runden nachholen, die vollständig bewertet, aber nicht entschieden sind. */
  async recover(): Promise<void> {
    for (const [taskId, t] of Object.entries((await this.load()).tasks)) {
      if (t.status === "reviewing" && t.queued.length === 0 && t.running.length === 0) await this.decide(taskId).catch((error: unknown) => this.deps.log.warn("Planprüfung: Entscheidung nach dem Neustart fehlgeschlagen", { taskId, message: message(error) }));
    }
  }

  /**
   * Die Runde ist vollständig? Dann entscheiden: überarbeiten lassen oder abschließen (Plan zur Freigabe, ggf. automatisch freigegeben).
   * Erst die Aktion (idempotent über `tryApply`), dann der Merker `done`; stürzt der Server dazwischen ab, holt `recover()` es nach.
   */
  private async decide(taskId: Id): Promise<void> {
    const t = (await this.load()).tasks[taskId];
    if (!t || t.status !== "reviewing" || t.queued.length > 0 || t.running.length > 0) return;
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    const plan = await read.plans.get(t.planId);
    if (!task || !plan || task.status !== "planning") return;
    const project = await read.projects.get(task.projectId);
    if (!project) return;

    const accepted = isAccepted(t.reviews, t.round, t.critics, t.threshold);
    if (!accepted && wantsRevision(t.reviews, t.round, t.critics, t.threshold) && t.round - 1 < t.maxRevisions) {
      await this.mutate((s) => {
        const own = s.tasks[taskId];
        if (own && own.planId === t.planId && own.round === t.round && own.status === "reviewing") own.status = "revising";
      });
      return;
    }

    const entries = t.reviews.filter((r) => r.round === t.round);
    const reasons: string[] = [];
    for (const r of entries) {
      if (r.requiresHuman) reasons.push(`Prüfer ${r.critic}: Mensch nötig${r.reason ? ` (${plain(r.reason, MAX_REASON_TEXT)})` : ""}`);
      else if (r.score === undefined) reasons.push(`Prüfer ${r.critic}: keine gültige Bewertung${r.notice ? ` (${plain(r.notice, 200)})` : ""}`);
    }
    const level = (project.automation === "autopilot" || project.automation === "semi-auto" || project.automation === "suggest" ? project.automation : "suggest") as AutomationLevel;
    const decision = autoApproveDecision({
      level,
      tracker: task.source.kind === "tracker",
      autopilotOn: AUTOPILOT_DEF ? this.deps.settings.resolve(AUTOPILOT_DEF, project.id).value : false,
      semiAutoOn: SEMI_DEF ? this.deps.settings.resolve(SEMI_DEF, project.id).value : false,
      accepted,
      files: plan.files,
      alwaysHuman: HUMAN_DEF ? this.deps.settings.resolve(HUMAN_DEF, project.id).value : "",
      requiresHuman: [],
    });
    // Gründe nur nennen, wenn ein Mensch wegen der Prüfung entscheiden muss (nicht angenommen oder Sperre); ein aus geschalteter Schalter ist kein Grund.
    const humanReasons = accepted ? decision.reasons : [...reasons, ...decision.reasons];
    const outcome: NonNullable<TaskState["outcome"]> = decision.approve ? "auto-approved" : accepted && decision.reasons.length === 0 ? "accepted" : "human";
    const scores = entries.map((r) => (r.score === undefined ? "–" : String(r.score))).join("/");
    const comment = `freigegeben durch Prüfer, Punkte ${scores}`;

    await this.deps.uow.run(async (tx, out) => {
      const current = await tx.tasks.get(taskId);
      if (!current || current.status !== "planning") return;
      // Mit Prüfern gibt es im Autopilot keine Freigabe „nebenbei“: erst awaiting-approval, dann (nur bei Annahme und Schalter) `system`.
      const moved = await this.deps.workflow.tryApply(tx, taskId, "plan-ready", out, "Planprüfung abgeschlossen", "semi-auto");
      if (!moved) return;
      out.push({ type: "plan.ready", plan });
      if (!decision.approve) return;
      await this.deps.workflow.apply(tx, taskId, "plan-approved", out, comment);
      await tx.plans.update(plan.id, { approval: { by: "system", at: this.deps.now().toISOString(), decision: "approved", comment } });
    });
    await this.mutate((s) => {
      const own = s.tasks[taskId];
      if (!own || own.planId !== t.planId) return;
      own.status = "done";
      own.outcome = outcome;
      own.humanReasons = humanReasons;
    });
  }

  // ---- Datei -----------------------------------------------------------------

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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("plan-review.json konnte nicht gelesen werden; es gilt: keine Prüfung", { message: message(error) });
      return { tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("plan-review.json ist beschädigt und wird ignoriert; es gilt: keine Prüfung", { message: message(error) });
      return { tasks: {} };
    }
  }

  /** Ändert eine Kopie des Zustands, schreibt sie atomar und übernimmt sie erst dann. `fn` kann `false` liefern: dann wird nichts geschrieben. */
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
