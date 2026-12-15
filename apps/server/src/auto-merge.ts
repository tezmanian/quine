import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { redactTokenPatterns } from "./agents.js";
import { failedTestNames, flakyNamesFor } from "./flaky-names.js";
import type { FlakyTests } from "./flaky-tests.js";
import { SYSTEM_AUDIT_ACTOR, type AuditLog } from "./audit-log.js";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CheckRun, Id, Logger, Project, PullRequest, ScmProvider, Task } from "@quine/plugin-sdk";
import type { CiRepair } from "./ci-repair.js";
import type { StaleBranch } from "./stale-branch.js";
import { latestRuns } from "./ci-repair.js";
import { isSystemTask } from "./learning-system.js";
import { globToRegExp, matchesAny, parseGlobs } from "./glob.js";
import type { TrackerRegistry } from "./intake.js";
import { pullRequestTitle, type PullRequestRef, type ScmEntry, type ScmRegistry } from "./pull-requests.js";
import type { QualityScorecard } from "./quality-scorecard.js";
import type { ReviewAgent } from "./review-agent.js";
import type { ReviewFeedbackIntake } from "./review-feedback.js";
import { REGISTRY, type BoolSettingDef, type IntSettingDef, type SettingsService, type StringSettingDef } from "./settings.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import { mergeGroup, type GroupMergeDeps } from "./pr-group-merge.js";
import type { PrRef } from "./review-diff.js";

/**
 * Automatisch mergen (Entscheidung 0030).
 *
 * `evaluate` läuft bei jeder Abfrage eines offenen PR von Quine in `in-review` (nach Review, CI und Konflikten, siehe `PullRequests`).
 * Die Voraussetzungen werden in fester Reihenfolge geprüft; die erste, die fehlt, ist der **Blocker** (Code und Text), der je Aufgabe
 * in `<dataDir>/auto-merge.json` steht und auf der Aufgabenseite erscheint. Erst wenn alle erfüllt sind, wird gemergt:
 *
 *  1. Merker `merging` und Tageszähler schreiben (atomar), dann Kopf und Zustand des PR erneut lesen;
 *  2. Squash mit `expectedHeadSha`: Hat sich der Kopf bewegt, lehnt der Hoster ab (409/422) und der Merker wird zurückgenommen;
 *  3. Merge-Commit merken (`watching`), im PR kommentieren und die Aufgabe nach `done` bringen (Grund im Verlauf).
 *
 * Immer nur ein Merge gleichzeitig je Projekt: solange ein Merge läuft oder die CI seines Merge-Commits noch offen ist, merged kein
 * weiterer PR des Projekts. `observe` (bei jeder Abfragerunde) wertet die CI des Merge-Commits aus: rot → Projekt pausieren, Meldung,
 * Kommentar am Quell-Ticket; ein Revert gibt es nie. Ein Neustart mitten im Merge lässt einen veralteten Merker zurück (`STALE_MS`).
 *
 * Hoster-Aufrufe laufen nie in einer Datenbank-Transaktion. Besitzer von `auto-merge.json` ist nur dieses Modul. Der Zustand gehört zu
 * dieser Installation (Zähler, laufende Merges) und ist nicht Teil von Export und Import (Entscheidung 0024).
 */

/** Ein Merker `merging` ohne Ergebnis gilt nach so langer Zeit als Rest eines Absturzes. */
export const STALE_MS = 10 * 60_000;
/** So lange wartet die Nachbeobachtung auf die CI des Merge-Commits, danach gibt sie auf (Hinweis im Log). */
export const OBSERVE_LIMIT_MS = 2 * 60 * 60_000;
/** Gibt es so lange keinen einzigen Lauf zum Merge-Commit, gilt: Das Projekt hat keine CI auf dem Standard-Branch. */
export const NO_RUNS_MS = 15 * 60_000;
/** Mehr Dateien liefert das SDK nicht; wird die Zahl erreicht, ist die Liste evtl. abgeschnitten: nie automatisch. */
export const MAX_FILES = 3000;
const MAX_ALERT_RUNS = 10;

const AUTO_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "merge.auto" && e.type === "bool");
const PER_DAY_DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "merge.maxPerDay" && e.type === "int");
const HUMAN_DEF = REGISTRY.find((e): e is StringSettingDef => e.key === "merge.alwaysHuman" && e.type === "string");
const RERUN_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "merge.rerunOnRed" && e.type === "bool");
const PAUSED_DEF = REGISTRY.find((e): e is BoolSettingDef => e.key === "project.paused" && e.type === "bool");

/** Die Gründe, aus denen ein PR (noch) nicht automatisch gemergt wird; die Web-UI übersetzt den Code. */
export const BLOCKER_CODES = [
  "paused",
  "unsupported",
  "review-off",
  "limit-off",
  "mergeable-unknown",
  "conflict",
  "review-missing",
  "review-invalid",
  "review-findings",
  "quality-block",
  "quality-missing",
  "ci-none",
  "ci-pending",
  "ci-failed",
  "fix-pending",
  "order-pending",
  "changes-requested",
  "protected-files",
  "too-many-files",
  "daily-limit",
  "other-merge",
  "freshness-unknown",
  "stale-updating",
  "stale-off",
  "update-requested",
  "update-limit",
  "head-changed",
  "branch-protection",
] as const;
export type BlockerCode = (typeof BLOCKER_CODES)[number];

const blockerSchema = z.object({ code: z.enum(BLOCKER_CODES), text: z.string(), at: z.string() });
export type Blocker = z.infer<typeof blockerSchema>;

const mergeSchema = z.object({
  status: z.enum(["merging", "watching", "green", "red", "timeout", "no-ci", "unknown"]),
  projectId: z.string(),
  headSha: z.string(),
  prNumber: z.number().int(),
  at: z.string(),
  mergeSha: z.string().optional(),
  /** Der einmalige Neustart der roten Läufe des Merge-Commits (`merge.rerunOnRed`): Zeitpunkt und IDs der roten Läufe davor; wird vor dem Aufruf gespeichert */
  rerun: z
    .object({
      at: z.string(),
      seenRunIds: z.array(z.string()),
      started: z.boolean().optional(),
      /** Die Tests sind schon in die Wackler-Liste gezählt (nie doppelt, auch nicht beim Fortsetzen) */
      counted: z.boolean().optional(),
      /** Namen der roten Läufe und, soweit aus den Annotations bekannt, ihrer fehlgeschlagenen Tests (vor dem Neustart gelesen); für die Wackler-Liste, wenn main danach grün ist */
      failedNames: z.array(z.string()).optional(),
      failedTests: z.record(z.array(z.string())).optional(),
    })
    .optional(),
});
export type MergeRecord = z.infer<typeof mergeSchema>;

const taskSchema = z.object({
  blocker: blockerSchema.optional(),
  /** Köpfe, zu denen schon wegen verbotener Merge-Regeln (403/405) kommentiert wurde */
  commentedHeads: z.array(z.string()).default([]),
  merge: mergeSchema.optional(),
});
type TaskState = z.infer<typeof taskSchema>;

const alertSchema = z.object({
  taskId: z.string(),
  prNumber: z.number().int(),
  mergeSha: z.string(),
  at: z.string(),
  runs: z.array(z.object({ name: z.string(), url: z.string().optional() })).default([]),
  /** Warum der gewünschte Rerun nicht ausgelöst werden konnte („Rerun nicht verfügbar“ / „Rerun nicht möglich: …“); fehlt bei älteren Dateien und wenn der Rerun lief oder nicht gewünscht war */
  rerunNote: z.string().optional(),
});
/** Meldung „main ist nach Auto-Merge von #N rot“ (Projektansicht, solange das Projekt pausiert ist) */
export type MainRedAlert = z.infer<typeof alertSchema>;

const stateSchema = z.object({
  tasks: z.record(taskSchema).default({}),
  days: z.record(z.object({ day: z.string(), count: z.number().int().min(0) })).default({}),
  alerts: z.record(alertSchema).default({}),
});
type State = z.infer<typeof stateSchema>;

/** Optionen für `mergeByHand`: `expectedHead` = der Kopf, den die Person gesehen hat; `dryRun` = nur prüfen; `finalize: false` = Aufgabe nicht nach `done` bringen (PR-Gruppe, nicht der letzte PR) */
export interface ManualMergeOptions {
  expectedHead?: string;
  dryRun?: boolean;
  finalize?: boolean;
  /** Automatischer Merge einer PR-Gruppe (nicht von Hand): Review-Agent und `merge.maxPerDay` müssen an sein, Kommentar und Verlauf nennen den Auto-Merge */
  auto?: boolean;
  /** Wie viele Merges der Aufruf insgesamt braucht (PR-Gruppe: alle PRs); das Tageslimit gilt für alle zusammen. Standard 1 */
  merges?: number;
}
export type ManualOutcome = MergeOutcome | { kind: "ready"; headSha: string };

export type MergeOutcome = { kind: "off" } | { kind: "merged"; sha: string } | { kind: "blocked"; code: BlockerCode; text: string };

type Merging = ScmProvider & Required<Pick<ScmProvider, "mergePullRequest" | "listPullRequestFiles" | "getChecks">>;
const canMerge = (scm: ScmProvider): scm is Merging => typeof scm.mergePullRequest === "function" && typeof scm.listPullRequestFiles === "function" && typeof scm.getChecks === "function";
/** Zusatz des GitHub-Plugins außerhalb des SDK (siehe inbox/2026-12-10-auto-merge.md): Abstand des Kopfes zum Basis-Branch */
type Freshness = { commitsBehindBase(repoUrl: string, number: number): Promise<{ headSha: string; behindBy: number }> };
const hasFreshness = (scm: ScmProvider): scm is ScmProvider & Freshness => typeof (scm as Partial<Freshness>).commitsBehindBase === "function";

/** Zusatz der SCM-Plugins außerhalb des SDK (siehe inbox/2026-12-14-rerun-commit-checks.md): fehlgeschlagene Läufe eines Commits neu starten */
type CommitRerun = { rerunCommitChecks(repoUrl: string, sha: string): Promise<number | void> };
const hasCommitRerun = (scm: ScmProvider): scm is ScmProvider & CommitRerun => typeof (scm as Partial<CommitRerun>).rerunCommitChecks === "function";

export interface AutoMergeDeps {
  uow: UnitOfWork;
  ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix">;
  review: Pick<ReviewFeedbackIntake, "pendingOrders">;
  /** Veraltete Pull Requests nachziehen (`merge.updateBranch`) */
  stale: Pick<StaleBranch, "evaluate">;
  reviewAgent: Pick<ReviewAgent, "mode" | "reviewFor" | "limitNote">;
  settings: Pick<SettingsService, "resolve" | "updateProjectValues">;
  scm: Pick<ScmRegistry, "get">;
  trackers: TrackerRegistry;
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Wackler-Liste: main nach dem Neustart grün zählt die roten Tests (bzw. Läufe); ohne: nicht gezählt */
  flaky?: Pick<FlakyTests, "record">;
  /** Meldung an die Web-UI (`server.error`) */
  reportError: (error: unknown, source: string) => void;
  /** Ist das der Learnings-PR des Projekts (Entscheidung 0033)? Er wird nie automatisch gemergt, egal wie `merge.*` steht; ohne: nur Aufgaben des Lernlaufs (`isSystemTask`) sind ausgenommen */
  isLearningsPr?: (projectId: Id, prNumber: number) => boolean;
  /** Aufgabe nach dem Merge nach `done` bringen (Grund im Verlauf); Sache von `PullRequests` */
  markMerged: (taskId: Id, prNumber: number, reason: string, mergedHead?: string) => Promise<void>;
  /** Der Pull Request ist grün und geprüft, ein Mensch muss mergen (Benachrichtigungen); der Empfänger sorgt für „je Aufgabe und Kopf höchstens einmal“ */
  onReadyToMerge?: (task: Task, project: Project, headSha: string) => void;
  /** Qualitäts-Scorecard: Stufe `block` sperrt den Merge; ohne: keine Sperre */
  quality?: Pick<QualityScorecard, "blockerFor">;
  /** Audit-Log: jeder automatische Merge als Eintrag `pr.merge` des Akteurs `system`; ohne: kein Eintrag */
  audit?: Pick<AuditLog, "record">;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));
/** Ein Pfad oder Name aus fremder Hand für Texte: eine Zeile, ohne Backticks, entschärft, gekürzt */
const inline = (text: string, max: number): string => neutralize(text.replace(/[`\r\n]/g, " ")).slice(0, max);
const SUCCESS = new Set(["success", "skipped", "neutral"]);

export class AutoMerge {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibvorgänge nacheinander */
  private chain: Promise<unknown> = Promise.resolve();
  /** Prüfen und Mergen nacheinander (ein Merge gleichzeitig) */
  private serial: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: AutoMergeDeps) {
    this.file = join(deps.dataDir, "auto-merge.json");
  }

  // ---- Lesen für die Web-UI -----------------------------------------------------

  /** Der letzte Grund, warum die Aufgabe nicht automatisch gemergt wurde (oder `undefined`). */
  async blockerOf(taskId: Id): Promise<Blocker | undefined> {
    const b = (await this.load()).tasks[taskId]?.blocker;
    return b === undefined ? undefined : { ...b };
  }

  /** Die Meldung „main rot nach Auto-Merge“, solange das Projekt pausiert ist (mit dem Fortsetzen ist sie erledigt). */
  async alertOf(projectId: Id): Promise<MainRedAlert | undefined> {
    const alert = (await this.load()).alerts[projectId];
    if (alert === undefined) return undefined;
    if (PAUSED_DEF && !this.deps.settings.resolve(PAUSED_DEF, projectId).value) return undefined;
    return structuredClone(alert);
  }

  /** Nur für Tests und die Doku: der Merker eines Merges. */
  async mergeOf(taskId: Id): Promise<MergeRecord | undefined> {
    const m = (await this.load()).tasks[taskId]?.merge;
    return m === undefined ? undefined : { ...m };
  }

  // ---- Auswertung ---------------------------------------------------------------

  /** Prüft die Voraussetzungen und mergt, wenn alle erfüllt sind. Fehler des Hosters werfen (der Aufrufer warnt, die nächste Abfrage versucht es erneut). */
  evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, info: PullRequest): Promise<MergeOutcome> {
    const run = this.serial.then(() => this.run(task, project, entry, pr, info));
    this.serial = run.catch(() => undefined);
    return run;
  }

  /**
   * Mergen von Hand (Reiter „Änderungen“, Recht `pr.merge`): dieselben Prüfungen wie beim Auto-Merge (offener PR, nicht pausiert,
   * mergebar, Review des Kopfes ohne wichtige Befunde, CI grün, keine offenen Aufträge oder Änderungswünsche, Tageslimit, kein anderer
   * Merge, Kopf aktuell) in derselben Warteschlange, dann Squash mit `expectedHeadSha`. Ausgenommen ist nur `merge.auto` (der Schalter
   * der Automatik); `merge.maxPerDay = 0` sperrt auch das Mergen von Hand. Es wird kein Blocker gespeichert;
   * `by` kommt in Kommentar, Verlauf und Log. Ein Fehler des Hosters wirft.
   */
  mergeByHand(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, by: string, opts: ManualMergeOptions = {}): Promise<ManualOutcome> {
    const run = this.serial.then(() => this.runByHand(task, project, entry, pr, by, opts));
    this.serial = run.catch(() => undefined);
    return run;
  }

  private async runByHand(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, by: string, opts: ManualMergeOptions): Promise<ManualOutcome> {
    const { settings, ci } = this.deps;
    const scm = entry.scm;
    const block = (code: BlockerCode, text: string): Promise<MergeOutcome> => Promise.resolve({ kind: "blocked", code, text });
    if (isSystemTask(task) || this.deps.isLearningsPr?.(project.id, pr.number) === true) return block("unsupported", "Dieser Pull Request wird nicht über die Aufgabenseite gemergt.");
    if (!canMerge(scm)) return block("unsupported", "Das SCM-Plugin kann nicht mergen (mergePullRequest, listPullRequestFiles und getChecks fehlen).");
    const current = await this.deps.uow.read.tasks.get(task.id);
    const info = await scm.getPullRequest(project.repoUrl, pr.number);
    if (current?.status !== "in-review" || info.state !== "open") return block("head-changed", "Der Pull Request ist nicht offen oder die Aufgabe ist nicht mehr in der Prüfung.");
    const stale = (await this.load()).tasks[task.id]?.merge;
    if (stale?.status === "merging") await this.mutate((s) => void delete s.tasks[task.id]?.merge);
    if (PAUSED_DEF && settings.resolve(PAUSED_DEF, project.id).value) return block("paused", "Das Projekt ist pausiert.");
    if (info.mergeable === false) return block("conflict", "Der Pull Request hat Konflikte mit dem Standard-Branch.");
    if (info.mergeable === undefined) return block("mergeable-unknown", "Der Hoster berechnet noch, ob der Pull Request mergebar ist.");

    const { headSha, runs } = await scm.getChecks(project.repoUrl, pr.number);
    if (opts.expectedHead !== undefined && opts.expectedHead !== headSha) return block("head-changed", "Der Pull Request hat sich seit der Ansicht geändert (neuer Kopf); bitte die Änderungen neu ansehen.");
    if (opts.auto === true && this.deps.reviewAgent.mode(project.id) === "off") return block("review-off", "Der Review-Agent ist aus; ohne ihn mergt Quine nie automatisch.");
    if (this.deps.reviewAgent.mode(project.id) !== "off") {
      const review = await this.deps.reviewAgent.reviewFor(task.id, headSha);
      if (!review) return block("review-missing", `Der Review-Agent hat den Commit ${headSha.slice(0, 12)} noch nicht geprüft.`);
      if (review.notice !== undefined && review.findings.length === 0) return block("review-invalid", "Der Review-Agent hat kein gültiges Ergebnis geliefert; bitte erst ein neues Review abwarten.");
      const important = review.findings.filter((f) => f.severity === "important").length;
      if (important > 0) return block("review-findings", `Der Review-Agent hat ${important} wichtige ${important === 1 ? "Befund" : "Befunde"} gemeldet.${await this.deps.reviewAgent.limitNote(task.id, project.id)}`);
    }
    const counted = latestRuns(runs);
    if (counted.length === 0) return block("ci-none", "Zum Commit gibt es noch keine CI-Läufe.");
    if (counted.some((r) => r.status !== "completed")) return block("ci-pending", "Die CI läuft noch.");
    const bad = counted.filter((r) => r.conclusion === undefined || !SUCCESS.has(r.conclusion));
    if (bad.length > 0) return block("ci-failed", `Die CI ist nicht grün: ${bad.slice(0, 5).map((r) => inline(r.name, 80)).join(", ")}.`);

    const taskState = await ci.taskState(task.id);
    if (taskState?.pendingFix !== undefined) return block("fix-pending", "Eine Nachbesserung ist beschlossen und noch nicht erledigt.");
    if ((await this.deps.review.pendingOrders(task.id)) > 0) return block("order-pending", "Ein /quine-Auftrag im Pull Request ist noch nicht erledigt.");
    if (typeof scm.listReviewFeedback === "function") {
      const open = openChangeRequests(await scm.listReviewFeedback(project.repoUrl, pr.number));
      if (open.length > 0) return block("changes-requested", `Ein Review mit Änderungswunsch ist offen (${open.map((a) => inline(a, 60)).join(", ")}).`);
    }

    // Dateien: dieselbe Liste `merge.alwaysHuman` wie beim Auto-Merge (Freigabe: genau dieselben Prüfungen); solche PRs mergt man im Hoster.
    const files = await scm.listPullRequestFiles(project.repoUrl, pr.number);
    if (files.length >= MAX_FILES) return block("too-many-files", `Der Pull Request ändert mindestens ${MAX_FILES} Dateien; solche Pull Requests mergt man im Hoster.`);
    const globs = parseGlobs(HUMAN_DEF ? settings.resolve(HUMAN_DEF, project.id).value : "").map(globToRegExp);
    const hit = files.find((f) => matchesAny(globs, f));
    if (hit !== undefined) return block("protected-files", `Der Pull Request ändert eine geschützte Datei (merge.alwaysHuman: ${inline(hit, 120)}); bitte im Hoster mergen.`);

    const perDay = PER_DAY_DEF ? settings.resolve(PER_DAY_DEF, project.id).value : 10;
    const state = await this.load();
    const day = this.day();
    const need = Math.max(1, opts.merges ?? 1);
    const used = state.days[project.id]?.day === day ? state.days[project.id]?.count ?? 0 : 0;
    if (perDay <= 0) return block("daily-limit", "Mergen ist gesperrt: merge.maxPerDay steht auf 0 (Auto-Merge und Mergen in Quine aus); bitte im Hoster mergen oder das Limit erhöhen.");
    if (used + need > perDay) return block("daily-limit", need > 1 ? `Das Tageslimit von ${perDay} Merges reicht nicht für alle ${need} Pull Requests der Gruppe (heute schon ${used}).` : `Das Tageslimit von ${perDay} Merges ist erreicht.`);
    const other = this.otherMerge(project.id, task.id);
    if (other !== undefined) return block("other-merge", `Der Pull Request #${other.prNumber} wird gerade gemergt oder seine CI auf dem Standard-Branch läuft noch.`);

    if (hasFreshness(scm)) {
      const behind = await scm.commitsBehindBase(project.repoUrl, pr.number);
      if (behind.headSha !== headSha) return block("head-changed", "Der Kopf des Pull Requests hat sich während der Prüfung geändert.");
      if (behind.behindBy > 0) return block("stale-off", `Der Pull Request ist ${behind.behindBy} Commits hinter dem Standard-Branch; bitte erst aktualisieren.`);
    }
    if (opts.dryRun === true) return { kind: "ready", headSha };
    return this.merge(task, project, scm, pr, headSha, perDay, block, opts.auto === true ? undefined : by, opts.finalize !== false);
  }

  /** Gruppen, die gerade ausgewertet oder gemergt werden (ein Durchlauf je Aufgabe) */
  private readonly groupBusy = new Set<Id>();

  /**
   * Auto-Merge einer PR-Gruppe (Entscheidung 0039, Baustein B): Erst wenn **alle** offenen Mitglieder die Prüfungen bestehen (CI grün, Review
   * ohne wichtige Befunde, Kopf unverändert, Tageslimit für alle n Merges), wird nach `mergeOrder` gemergt. Bei ausgeschaltetem
   * `merge.auto` gibt es nur die Benachrichtigung „bereit zum Merge“, wenn alle bereit sind. Der Blocker nennt das Repo des ersten Hindernisses.
   */
  async evaluateGroup(task: Task, project: Project, refs: readonly PrRef[], hooks: Pick<GroupMergeDeps, "groups" | "stopped"> = {}): Promise<MergeOutcome> {
    const { settings } = this.deps;
    if (isSystemTask(task) || refs.length === 0) return { kind: "off" };
    if (this.groupBusy.has(task.id)) return { kind: "off" };
    this.groupBusy.add(task.id);
    try {
      const scmFor = (ref: PrRef, p: Project): ScmEntry | undefined => this.deps.scm.get(ref.scmPlugin ?? p.scmPlugin);
      const block = async (code: BlockerCode, text: string): Promise<MergeOutcome> => {
        await this.setBlocker(task.id, { code, text });
        return { kind: "blocked", code, text };
      };
      const auto = AUTO_DEF !== undefined && settings.resolve(AUTO_DEF, project.id).value;
      const deps: GroupMergeDeps = { autoMerge: this, scmFor, ...hooks };
      if (!auto) {
        // Nur prüfen: sind alle bereit, ist ein Mensch dran
        await this.setBlocker(task.id, undefined);
        const heads: string[] = [];
        for (const ref of refs) {
          const entry = scmFor(ref, project);
          if (!entry) return { kind: "off" };
          const out = await this.runByHand(task, { ...project, repoUrl: ref.repoUrl }, entry, { number: ref.number, url: ref.url }, "auto", { dryRun: true, merges: refs.length });
          if (out.kind !== "ready") return { kind: "off" };
          heads.push(out.headSha);
        }
        this.deps.onReadyToMerge?.(task, project, heads.join("+"));
        return { kind: "off" };
      }
      if (PAUSED_DEF && settings.resolve(PAUSED_DEF, project.id).value) return block("paused", "Das Projekt ist pausiert.");
      if (this.deps.reviewAgent.mode(project.id) === "off") return block("review-off", "Der Review-Agent ist aus; ohne ihn mergt Quine nie automatisch.");
      const perDay = PER_DAY_DEF ? settings.resolve(PER_DAY_DEF, project.id).value : 10;
      if (perDay <= 0) return block("limit-off", "Automatische Merges je Tag steht auf 0.");
      const result = await mergeGroup(deps, task, project, refs, { by: "auto", auto: true });
      if (result.kind === "merged") {
        await this.setBlocker(task.id, undefined);
        return { kind: "merged", sha: result.merged.at(-1)?.sha ?? "" };
      }
      return block(result.code === "no-pr" ? "unsupported" : result.code, result.text);
    } finally {
      this.groupBusy.delete(task.id);
    }
  }

  private async run(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, info: PullRequest): Promise<MergeOutcome> {
    const { settings, ci } = this.deps;
    // Der Learnings-PR (Entscheidung 0033) ist ausdrücklich ausgenommen: kein Merge und kein Blocker, auch nicht bei `merge.auto` und geänderten `merge.alwaysHuman`-Werten.
    if (isSystemTask(task) || this.deps.isLearningsPr?.(project.id, pr.number) === true) return { kind: "off" };
    if (!AUTO_DEF || !settings.resolve(AUTO_DEF, project.id).value) {
      await this.setBlocker(task.id, undefined);
      await this.notifyReady(task, project, entry.scm, pr, info);
      return { kind: "off" };
    }
    const scm = entry.scm;
    const block = async (code: BlockerCode, text: string): Promise<MergeOutcome> => {
      await this.setBlocker(task.id, { code, text });
      return { kind: "blocked", code, text };
    };
    /** Ein Mensch muss ran, obwohl CI und Review passen: Benachrichtigung „bereit zum Merge“ */
    const human = (headSha: string, code: BlockerCode, text: string): Promise<MergeOutcome> => {
      this.deps.onReadyToMerge?.(task, project, headSha);
      return block(code, text);
    };
    const current = await this.deps.uow.read.tasks.get(task.id);
    if (current?.status !== "in-review" || info.state !== "open") return { kind: "off" };

    // Ein Merker `merging` bei offenem PR: der Merge ist nie angekommen (Absturz dazwischen); die Prüfung beginnt von vorn.
    const stale = (await this.load()).tasks[task.id]?.merge;
    if (stale?.status === "merging") await this.mutate((s) => void delete s.tasks[task.id]?.merge);

    if (PAUSED_DEF && settings.resolve(PAUSED_DEF, project.id).value) return block("paused", "Das Projekt ist pausiert.");
    if (!canMerge(scm)) return block("unsupported", "Das SCM-Plugin kann nicht mergen (mergePullRequest, listPullRequestFiles und getChecks fehlen).");
    if (this.deps.reviewAgent.mode(project.id) === "off") return block("review-off", "Der Review-Agent ist aus; ohne ihn mergt Quine nie automatisch.");
    const perDay = PER_DAY_DEF ? settings.resolve(PER_DAY_DEF, project.id).value : 10;
    if (perDay <= 0) return block("limit-off", "Automatische Merges je Tag steht auf 0.");

    if (info.mergeable === false) return block("conflict", "Der Pull Request hat Konflikte mit dem Standard-Branch.");
    if (info.mergeable === undefined) return block("mergeable-unknown", "Der Hoster berechnet noch, ob der Pull Request mergebar ist.");

    // Review des Agenten für genau diesen Kopf
    const { headSha, runs } = await scm.getChecks(project.repoUrl, pr.number);
    const review = await this.deps.reviewAgent.reviewFor(task.id, headSha);
    if (!review) return block("review-missing", `Der Review-Agent hat den Commit ${headSha.slice(0, 12)} noch nicht geprüft.`);
    if (review.notice !== undefined && review.findings.length === 0) return block("review-invalid", "Der Review-Agent hat kein gültiges Ergebnis geliefert; ohne gültiges Review mergt Quine nicht.");
    const important = review.findings.filter((f) => f.severity === "important").length;
    if (important > 0) return block("review-findings", `Der Review-Agent hat ${important} wichtige ${important === 1 ? "Befund" : "Befunde"} gemeldet.${await this.deps.reviewAgent.limitNote(task.id, project.id)}`);

    // Qualitäts-Scorecard (Standard aus): Stufe `block` rot für genau diesen Kopf
    const quality = await this.deps.quality?.blockerFor(task.id, project.id, headSha);
    if (quality) return block(quality.code, quality.text);

    // CI zum Kopf
    const counted = latestRuns(runs);
    if (counted.length === 0) return block("ci-none", "Zum Commit gibt es noch keine CI-Läufe.");
    if (counted.some((r) => r.status !== "completed")) return block("ci-pending", "Die CI läuft noch.");
    const bad = counted.filter((r) => r.conclusion === undefined || !SUCCESS.has(r.conclusion));
    if (bad.length > 0) return block("ci-failed", `Die CI ist nicht grün: ${bad.slice(0, 5).map((r) => inline(r.name, 80)).join(", ")}.`);

    // Offene Wünsche
    const taskState = await ci.taskState(task.id);
    if (taskState?.pendingFix !== undefined) return block("fix-pending", "Eine Nachbesserung ist beschlossen und noch nicht erledigt.");
    if ((await this.deps.review.pendingOrders(task.id)) > 0) return block("order-pending", "Ein /quine-Auftrag im Pull Request ist noch nicht erledigt.");
    if (typeof scm.listReviewFeedback === "function") {
      const open = openChangeRequests(await scm.listReviewFeedback(project.repoUrl, pr.number));
      if (open.length > 0) return block("changes-requested", `Ein Review mit Änderungswunsch ist offen (${open.map((a) => inline(a, 60)).join(", ")}).`);
    }

    // Dateien
    const files = await scm.listPullRequestFiles(project.repoUrl, pr.number);
    if (files.length >= MAX_FILES) return human(headSha, "too-many-files", `Der Pull Request ändert mindestens ${MAX_FILES} Dateien; solche Pull Requests prüft ein Mensch.`);
    const globs = parseGlobs(HUMAN_DEF ? settings.resolve(HUMAN_DEF, project.id).value : "").map(globToRegExp);
    const hit = files.find((f) => matchesAny(globs, f));
    if (hit !== undefined) return human(headSha, "protected-files", `Der Pull Request ändert eine Datei, die ein Mensch prüft (${inline(hit, 120)}).`);

    // Tageslimit und ein Merge je Projekt
    const state = await this.load();
    const day = this.day();
    if ((state.days[project.id]?.day === day ? state.days[project.id]?.count ?? 0 : 0) >= perDay) return block("daily-limit", `Das Tageslimit von ${perDay} automatischen Merges ist erreicht.`);
    const other = this.otherMerge(project.id, task.id);
    if (other !== undefined) return block("other-merge", `Der Pull Request #${other.prNumber} wird gerade gemergt oder seine CI auf dem Standard-Branch läuft noch.`);

    // Aktuell zum Standard-Branch, sonst zieht `StaleBranch` ihn nach (`merge.updateBranch`); bei `off` bleibt nur die Prüfung „main ist weiter“.
    const fresh = await this.deps.stale.evaluate(task, project, entry, pr);
    switch (fresh.kind) {
      case "unknown":
        return block("freshness-unknown", "Das SCM-Plugin kann nicht prüfen, ob der Pull Request aktuell ist.");
      case "off": {
        if (!hasFreshness(scm)) return block("freshness-unknown", "Das SCM-Plugin kann nicht prüfen, ob der Pull Request aktuell ist.");
        const behind = await scm.commitsBehindBase(project.repoUrl, pr.number);
        if (behind.headSha !== headSha) return block("head-changed", "Der Kopf des Pull Requests hat sich während der Prüfung geändert.");
        if (behind.behindBy > 0) return human(headSha, "stale-off", `Der Pull Request ist ${behind.behindBy} Commits hinter dem Standard-Branch, und merge.updateBranch steht auf off; ein Mensch muss ihn aktualisieren.`);
        break;
      }
      case "updating":
        return block("stale-updating", `Der Pull Request ist veraltet (${fresh.behindBy} Commits hinter dem Standard-Branch); main wird nachgezogen, danach läuft die CI neu.`);
      case "waiting-ci":
        return block("ci-pending", "main ist nachgezogen; die CI des neuen Commits ist noch nicht grün.");
      case "no-checks":
        return block("ci-none", "Zum nachgezogenen Commit gibt es nach der Frist noch keine CI-Läufe (Hinweis im Pull Request).");
      case "conflict":
        return block("conflict", "Der Pull Request hat Konflikte mit dem Standard-Branch; Quine löst sie zuerst.");
      case "tried":
        return block("update-requested", "Der Pull Request ist nicht aktuell; die Aktualisierung wurde für diesen Commit schon versucht.");
      case "busy":
        return block("fix-pending", "Eine Nachbesserung ist beschlossen und noch nicht erledigt.");
      case "review-first":
        return block("review-findings", `Der Pull Request ist veraltet; main wird nach den offenen Befunden und Aufträgen nachgezogen.${fresh.note}`);
      case "limit":
        return human(headSha, "update-limit", `Der Pull Request ist ${fresh.behindBy} Commits hinter dem Standard-Branch, aber die Obergrenze für automatische Nachbesserungen ist erreicht.`);
      case "fresh":
        if (fresh.headSha !== headSha) return block("head-changed", "Der Kopf des Pull Requests hat sich während der Prüfung geändert.");
        break;
    }

    return this.merge(task, project, scm, pr, headSha, perDay, block);
  }

  /** Auto-Merge aus: Der Pull Request ist mergebar, die CI grün: ein Mensch mergt (Benachrichtigung, je Kopf einmal). Zusatz; Fehler bleiben still. */
  private async notifyReady(task: Task, project: Project, scm: ScmProvider, pr: PullRequestRef, info: PullRequest): Promise<void> {
    if (!this.deps.onReadyToMerge || typeof scm.getChecks !== "function" || info.state !== "open" || info.mergeable !== true) return;
    try {
      if ((await this.deps.uow.read.tasks.get(task.id))?.status !== "in-review") return;
      const { headSha, runs } = await scm.getChecks(project.repoUrl, pr.number);
      const counted = latestRuns(runs);
      if (counted.length === 0 || counted.some((r) => r.status !== "completed" || r.conclusion === undefined || !SUCCESS.has(r.conclusion))) return;
      this.deps.onReadyToMerge(task, project, headSha);
    } catch {
      /* Zusatz */
    }
  }

  private async merge(task: Task, project: Project, scm: Merging, pr: PullRequestRef, headSha: string, perDay: number, block: (c: BlockerCode, t: string) => Promise<MergeOutcome>, by?: string, finalize = true): Promise<MergeOutcome> {
    const day = this.day();
    const at = this.deps.now().toISOString();
    // 1. Erst der Merker und der Tageszähler, dann der Merge.
    await this.mutate((s) => {
      this.taskOf(s, task.id).merge = { status: "merging", projectId: project.id, headSha, prNumber: pr.number, at };
      const d = s.days[project.id];
      s.days[project.id] = d?.day === day ? { day, count: d.count + 1 } : { day, count: 1 };
    });
    const rollback = (): Promise<void> =>
      this.mutate((s) => {
        delete s.tasks[task.id]?.merge;
        const d = s.days[project.id];
        if (d?.day === day && d.count > 0) d.count -= 1;
      }).catch(() => undefined);
    try {
      // 2. Kopf und Zustand direkt vor dem Merge noch einmal lesen.
      const [fresh, again] = await Promise.all([scm.getPullRequest(project.repoUrl, pr.number), scm.getChecks(project.repoUrl, pr.number)]);
      const again2 = await this.deps.uow.read.tasks.get(task.id);
      const paused = PAUSED_DEF ? this.deps.settings.resolve(PAUSED_DEF, project.id).value : false;
      if (fresh.state !== "open" || again.headSha !== headSha || again2?.status !== "in-review" || paused) {
        await rollback();
        return block("head-changed", "Der Kopf des Pull Requests hat sich vor dem Merge geändert; die Prüfung beginnt von vorn.");
      }
      let sha: string;
      try {
        sha = (await scm.mergePullRequest(project.repoUrl, pr.number, { method: "squash", expectedHeadSha: headSha, title: `${pullRequestTitle(task.title)} (#${pr.number})` })).sha;
      } catch (error) {
        await rollback();
        const status = (error as { status?: unknown }).status;
        if (status === 409 || status === 422) return block("head-changed", "Der Hoster hat den Merge abgelehnt, weil sich der Kopf geändert hat; die Prüfung beginnt von vorn.");
        if (status === 403 || status === 405) {
          await this.commentOnce(task, project, scm, pr, headSha, `Automatischer Merge nicht möglich (Commit ${headSha.slice(0, 12)}): ${inline(message(error), 300)} Bitte ein Mensch ansehen.`);
          this.deps.onReadyToMerge?.(task, project, headSha);
          return block("branch-protection", `Der Hoster erlaubt den Merge nicht (Schutzregeln, fehlende Freigabe oder Rechte): ${inline(message(error), 200)}`);
        }
        throw error;
      }
      // 3. Merge-Commit merken, kommentieren, Aufgabe abschließen.
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.merge = { status: "watching", projectId: project.id, headSha, prNumber: pr.number, at: this.deps.now().toISOString(), mergeSha: sha };
        delete t.blocker;
      });
      this.deps.log.info(by === undefined ? "Auto-Merge: Pull Request gemergt" : "Pull Request von Hand gemergt", { taskId: task.id, by, pr: pr.number, kopf: headSha.slice(0, 12), merge: sha.slice(0, 12), limit: perDay });
      // Von Hand (`by`): Das Audit-Log schreibt die Route der Anfrage mit dem Benutzer; hier nur der automatische Merge.
      if (by === undefined) await this.deps.audit?.record({ actor: SYSTEM_AUDIT_ACTOR, action: "pr.merge", projectId: project.id, target: { type: "pr", id: String(pr.number) }, result: "ok", detail: `Auto-Merge, Aufgabe ${task.id}, Merge-Commit ${sha.slice(0, 12)}` });
      const reason = by === undefined ? `Automatisch gemergt (CI grün, Review ohne wichtige Befunde, Kopf ${headSha.slice(0, 12)})` : `Gemergt in Quine von ${inline(by, 80)} (CI grün, Review ohne wichtige Befunde, Kopf ${headSha.slice(0, 12)})`;
      try {
        await scm.comment(project.repoUrl, pr.number, withMarker(`${reason}. Merge-Commit ${sha.slice(0, 12)}.`, by === undefined ? "auto-merge" : "manual-merge", task.id));
      } catch (error) {
        this.deps.log.warn("Auto-Merge: Kommentar im Pull Request fehlgeschlagen", { taskId: task.id, message: message(error) });
      }
      try {
        if (finalize) await this.deps.markMerged(task.id, pr.number, reason, headSha);
      } catch (error) {
        // Die nächste Abfrage sieht den Merge und bucht ihn auf dem normalen Weg.
        this.deps.log.warn("Auto-Merge: Aufgabe konnte nicht nach done gebracht werden", { taskId: task.id, message: message(error) });
      }
      return { kind: "merged", sha };
    } catch (error) {
      // Fehler vor dem Merge (Hoster nicht erreichbar): Merker zurücknehmen, sofern der Merge nicht angekommen ist.
      if ((await this.load()).tasks[task.id]?.merge?.status === "merging") await rollback();
      throw error;
    }
  }

  /** Einmal je Kopf im PR kommentieren, wenn der Hoster den Merge verbietet (kein Kommentar-Strom bei jeder Abfrage). */
  private async commentOnce(task: Task, project: Project, scm: ScmProvider, pr: PullRequestRef, headSha: string, text: string): Promise<void> {
    if ((await this.load()).tasks[task.id]?.commentedHeads.includes(headSha)) return;
    await this.mutate((s) => void this.taskOf(s, task.id).commentedHeads.push(headSha));
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "auto-merge", task.id));
    } catch (error) {
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.commentedHeads = t.commentedHeads.filter((h) => h !== headSha);
      }).catch(() => undefined);
      this.deps.log.warn("Auto-Merge: Kommentar im Pull Request fehlgeschlagen", { taskId: task.id, message: message(error) });
    }
  }

  // ---- Nachbeobachtung ----------------------------------------------------------

  /** Wertet die CI aller Merge-Commits aus, die noch beobachtet werden; bei Rot wird das Projekt pausiert. Fehler je Aufgabe nur warnen. */
  async observe(): Promise<void> {
    const entries = Object.entries((await this.load()).tasks).filter(([, t]) => t.merge?.status === "watching" || t.merge?.status === "merging");
    for (const [taskId, t] of entries) {
      try {
        await this.observeOne(taskId, t.merge as MergeRecord);
      } catch (error) {
        this.deps.log.warn("Auto-Merge: CI des Merge-Commits konnte nicht abgefragt werden", { taskId, message: message(error) });
      }
    }
    await this.observeResumed();
  }

  /**
   * Der Betreiber hat ein nach rotem Neustart pausiertes Projekt fortgesetzt: Sind die Läufe des Merge-Commits jetzt alle grün,
   * zählt die Wackler-Liste die Tests des Merkers einmalig. Ist der Neustart rot geblieben, wird nichts gezählt.
   */
  private async observeResumed(): Promise<void> {
    const state = await this.load();
    const entries = Object.entries(state.tasks).filter(([taskId, t]) => {
      const m = t.merge;
      return m?.status === "red" && m.rerun !== undefined && m.rerun.counted !== true && m.mergeSha !== undefined && state.alerts[m.projectId]?.taskId === taskId;
    });
    for (const [taskId, t] of entries) {
      const merge = t.merge as MergeRecord;
      try {
        if (PAUSED_DEF && this.deps.settings.resolve(PAUSED_DEF, merge.projectId).value) continue;
        const project = await this.deps.uow.read.projects.get(merge.projectId);
        const entry = project ? this.deps.scm.get(project.scmPlugin) : undefined;
        if (!project || !entry || merge.mergeSha === undefined || typeof entry.scm.getCommitChecks !== "function") continue;
        const runs = latestRuns(await entry.scm.getCommitChecks(project.repoUrl, merge.mergeSha));
        if (runs.length === 0 || runs.some((r) => r.status !== "completed" || r.conclusion === undefined || !SUCCESS.has(r.conclusion))) continue;
        await this.countRerun(taskId, project, merge, runs);
      } catch (error) {
        this.deps.log.warn("Auto-Merge: Fortsetzen nach rotem Neustart konnte nicht ausgewertet werden", { taskId, message: message(error) });
      }
    }
  }

  /** Wackler: nur Läufe, die jetzt grün sind; je Lauf seine Tests, sonst der Name des Laufs. Höchstens einmal je Merge (`counted`, vor dem Zählen gespeichert). */
  private async countRerun(taskId: Id, project: Project, merge: MergeRecord, runs: readonly CheckRun[]): Promise<void> {
    if (merge.rerun === undefined || merge.rerun.counted === true) return;
    const green = new Set(runs.map((r) => r.name));
    const names = flakyNamesFor((merge.rerun.failedNames ?? []).filter((n) => green.has(n)), merge.rerun.failedTests);
    let first = false;
    await this.mutate((s) => {
      const m = s.tasks[taskId]?.merge;
      if (m?.rerun && m.rerun.counted !== true) {
        m.rerun.counted = true;
        first = true;
      }
    });
    if (first && names.length > 0) await this.deps.flaky?.record(project.id, names);
  }

  private async observeOne(taskId: Id, merge: MergeRecord): Promise<void> {
    const age = this.deps.now().getTime() - Date.parse(merge.at);
    if (merge.status === "merging") {
      // Rest eines Absturzes: War der PR gemergt, kennen wir den Merge-Commit nicht (nicht beobachtbar); sonst ist nichts passiert.
      if (age < STALE_MS) return;
      const task = await this.deps.uow.read.tasks.get(taskId);
      await this.mutate((s) => {
        const own = this.taskOf(s, taskId);
        if (task?.status === "in-review") delete own.merge;
        else if (own.merge?.status === "merging") own.merge.status = "unknown";
      });
      return;
    }
    const { mergeSha } = merge;
    const project = await this.deps.uow.read.projects.get(merge.projectId);
    const entry = project ? this.deps.scm.get(project.scmPlugin) : undefined;
    if (!project || !entry || mergeSha === undefined || typeof entry.scm.getCommitChecks !== "function") {
      await this.finish(taskId, "unknown");
      return;
    }
    const runs = latestRuns(await entry.scm.getCommitChecks(project.repoUrl, mergeSha));
    if (runs.length === 0) {
      if (age >= NO_RUNS_MS) {
        this.deps.log.info("Auto-Merge: Zum Merge-Commit gibt es keine CI-Läufe, es wird nichts beobachtet", { taskId, commit: mergeSha.slice(0, 12) });
        await this.finish(taskId, "no-ci");
      }
      return;
    }
    if (runs.some((r) => r.status !== "completed")) {
      // Merken, dass der Hoster nach dem Rerun umgestellt hat (gleiche Lauf-IDs, z. B. bei Gitea).
      if (merge.rerun !== undefined && merge.rerun.started !== true) {
        await this.mutate((s) => {
          const m = s.tasks[taskId]?.merge;
          if (m?.rerun) m.rerun.started = true;
        });
      }
      // Nach einem Neustart der Läufe gilt die Zeitgrenze ab dem Neustart.
      const waited = merge.rerun === undefined ? age : this.deps.now().getTime() - Date.parse(merge.rerun.at);
      if (waited >= OBSERVE_LIMIT_MS) {
        this.deps.log.warn("Auto-Merge: Die CI des Merge-Commits ist nach der Zeitgrenze nicht fertig; die Beobachtung endet", { taskId, commit: mergeSha.slice(0, 12) });
        await this.finish(taskId, "timeout");
      }
      return;
    }
    const bad = runs.filter((r) => r.conclusion === undefined || !SUCCESS.has(r.conclusion));
    if (bad.length === 0) {
      await this.finish(taskId, "green");
      if (merge.rerun !== undefined) await this.rerunGreen(taskId, project, merge, mergeSha, runs);
      return;
    }
    const rerun = merge.rerun;
    if (rerun === undefined) {
      // Grund, warum der gewünschte Rerun ausbleibt: erscheint im Alarm (Kommentar, Meldung, Banner)
      let rerunNote: string | undefined;
      if (RERUN_DEF && this.deps.settings.resolve(RERUN_DEF, project.id).value) {
        if (hasCommitRerun(entry.scm)) {
          // Die Testnamen vor dem Neustart lesen (der Hoster ersetzt die Annotations danach) und mit dem Merker speichern.
          const failedTests = this.deps.flaky ? await failedTestNames(entry.scm, project.repoUrl, bad, this.deps.log) : {};
          // Erst merken, dann auslösen: Ein Neustart des Servers startet nie einen zweiten Lauf.
          await this.mutate((s) => {
            const m = s.tasks[taskId]?.merge;
            if (m) m.rerun = { at: this.deps.now().toISOString(), seenRunIds: bad.map((r) => r.id), failedNames: bad.map((r) => r.name), ...(Object.keys(failedTests).length > 0 ? { failedTests } : {}) };
          });
          try {
            const started = await entry.scm.rerunCommitChecks(project.repoUrl, mergeSha);
            // Ältere Plugin-Stände geben nichts zurück: das gilt als gestartet. Nur eine ausdrückliche 0 heißt „nichts gefunden“.
            if (started !== 0) {
              this.deps.log.info("Auto-Merge: main ist rot, die fehlgeschlagenen Läufe werden einmal neu gestartet", { taskId, commit: mergeSha.slice(0, 12) });
              return;
            }
            rerunNote = "Rerun nicht möglich: keine fehlgeschlagenen Läufe zum Commit gefunden";
            this.deps.log.warn("Auto-Merge: Neustart der roten Läufe von main nicht möglich, der Hoster nennt keine fehlgeschlagenen Läufe zum Commit; das Projekt wird pausiert", { taskId, commit: mergeSha.slice(0, 12) });
          } catch (error) {
            // Erst von Token-Mustern bereinigen, dann kürzen: Ein an der Kürzung zerschnittenes Token bliebe sonst unerkannt.
            const reason = inline(redactTokenPatterns(message(error)), 200);
            rerunNote = `Rerun nicht möglich: ${reason}`;
            this.deps.log.warn("Auto-Merge: Neustart der roten Läufe von main fehlgeschlagen; das Projekt wird pausiert", { taskId, message: reason });
          }
        } else {
          rerunNote = "Rerun nicht verfügbar: das SCM-Plugin kann die Läufe eines Commits nicht neu starten (rerunCommitChecks fehlt)";
          this.deps.log.warn("Auto-Merge: merge.rerunOnRed ist an, aber das SCM-Plugin hat keine Methode rerunCommitChecks; das Projekt wird pausiert", { taskId, plugin: project.scmPlugin });
        }
      }
      await this.finish(taskId, "red");
      await this.mainRed(taskId, project, merge, mergeSha, bad, false, rerunNote);
      return;
    }
    // Nach dem Neustart: Zeigt der Hoster noch dieselben roten Läufe, ist das neue Ergebnis noch nicht da.
    if (rerun.started !== true && bad.every((r) => rerun.seenRunIds.includes(r.id)) && this.deps.now().getTime() - Date.parse(rerun.at) < OBSERVE_LIMIT_MS) return;
    await this.finish(taskId, "red");
    await this.mainRed(taskId, project, merge, mergeSha, bad, true);
  }

  /** Grün nach dem Neustart: keine Pause, Eintrag im Log und Hinweis im Pull Request. */
  private async rerunGreen(taskId: Id, project: Project, merge: MergeRecord, mergeSha: string, runs: readonly CheckRun[]): Promise<void> {
    this.deps.log.info("Auto-Merge: main nach Rerun grün", { taskId, projectId: project.id, commit: mergeSha.slice(0, 12) });
    const scm = this.deps.scm.get(project.scmPlugin)?.scm;
    await this.countRerun(taskId, project, merge, runs);
    try {
      await scm?.comment(project.repoUrl, merge.prNumber, withMarker(`main nach Rerun grün: Die CI des Merge-Commits ${mergeSha.slice(0, 12)} war zuerst rot und ist nach dem einmaligen Neustart der fehlgeschlagenen Läufe grün. Das Projekt bleibt aktiv.`, "auto-merge", taskId));
    } catch (error) {
      this.deps.log.warn("Auto-Merge: Kommentar im Pull Request fehlgeschlagen", { taskId, message: message(error) });
    }
  }

  private finish(taskId: Id, status: MergeRecord["status"]): Promise<void> {
    return this.mutate((s) => {
      const m = s.tasks[taskId]?.merge;
      if (m) m.status = status;
    });
  }

  /** Rot: Projekt pausieren, Meldung für die Web-UI, Ticket bzw. Kommentar am Quell-Ticket. Der Merker `red` steht schon (einmalig). Kein Revert. */
  private async mainRed(taskId: Id, project: Project, merge: MergeRecord, mergeSha: string, bad: readonly CheckRun[], afterRerun = false, rerunNote?: string): Promise<void> {
    const runs = bad.slice(0, MAX_ALERT_RUNS).map((r) => ({ name: inline(r.name, 100), ...(r.url === undefined ? {} : { url: r.url }) }));
    await this.mutate((s) => {
      s.alerts[project.id] = { taskId, prNumber: merge.prNumber, mergeSha, at: this.deps.now().toISOString(), runs, ...(rerunNote === undefined ? {} : { rerunNote }) };
    });
    try {
      await this.deps.settings.updateProjectValues(project.id, { "project.paused": true });
    } catch (error) {
      this.deps.reportError(error, "auto-merge");
    }
    const title = `main ist nach Auto-Merge von #${merge.prNumber} rot${afterRerun ? " (auch nach einem Neustart der Läufe)" : ""}`;
    this.deps.log.warn(title, { projectId: project.id, taskId, commit: mergeSha.slice(0, 12) });
    this.deps.reportError(new Error(`${title}; Projekt ${project.name} ist pausiert${rerunNote === undefined ? "" : `; ${rerunNote}`}`), "auto-merge");
    const task = await this.deps.uow.read.tasks.get(taskId);
    const externalId = task?.source.kind === "tracker" ? task.source.externalId : undefined;
    const tracker = project.trackerPlugin ? this.deps.trackers.get(project.trackerPlugin) : undefined;
    if (!task || !tracker || externalId === undefined) return;
    // Das SDK kennt kein „Ticket anlegen“ (siehe inbox): Rückfall ist ein Kommentar am Quell-Ticket der Aufgabe.
    const lines = runs.map((r) => `- ${r.name}${r.url === undefined ? "" : `: ${r.url}`}`);
    const text = `${title} (Commit ${mergeSha.slice(0, 12)}). Quine hat das Projekt pausiert und merged nichts mehr, bis ein Mensch es fortsetzt. Es gibt keinen automatischen Revert.${rerunNote === undefined ? "" : `\n\n${rerunNote}. Die roten Läufe wurden nicht neu gestartet (merge.rerunOnRed).`}\n\nFehlgeschlagene Läufe:\n${lines.join("\n")}`;
    try {
      await tracker.comment(externalId, withMarker(text, "main-red", task.id));
    } catch (error) {
      this.deps.log.warn("Auto-Merge: Kommentar im Ticket zur roten CI auf dem Standard-Branch fehlgeschlagen", { taskId, message: message(error) });
    }
  }

  // ---- Hilfen ---------------------------------------------------------------------

  private day(): string {
    return this.deps.now().toISOString().slice(0, 10);
  }

  /** Läuft für das Projekt gerade ein anderer Merge (oder seine CI auf dem Standard-Branch)? */
  private otherMerge(projectId: Id, taskId: Id): MergeRecord | undefined {
    const now = this.deps.now().getTime();
    for (const [id, t] of Object.entries(this.state?.tasks ?? {})) {
      const m = t.merge;
      if (id === taskId || m?.projectId !== projectId) continue;
      if (m.status === "watching" || (m.status === "merging" && now - Date.parse(m.at) < STALE_MS)) return m;
    }
    return undefined;
  }

  private async setBlocker(taskId: Id, blocker: { code: BlockerCode; text: string } | undefined): Promise<void> {
    const old = (await this.load()).tasks[taskId]?.blocker;
    if (old?.code === blocker?.code && old?.text === blocker?.text) return;
    if (blocker === undefined && old === undefined) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      if (blocker === undefined) delete t.blocker;
      else t.blocker = { ...blocker, at: this.deps.now().toISOString() };
    });
  }

  // ---- Datei ----------------------------------------------------------------------

  private taskOf(state: State, taskId: Id): TaskState {
    return (state.tasks[taskId] ??= { commentedHeads: [] });
  }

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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("auto-merge.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {}, days: {}, alerts: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("auto-merge.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {}, days: {}, alerts: {} };
    }
  }

  /** Ändert eine Kopie des Zustands, schreibt sie atomar (temporäre Datei, dann `rename`) und übernimmt sie erst dann. */
  private mutate(fn: (state: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

/** Autoren, deren letztes entscheidendes Review „Änderungen gewünscht“ ist (ohne spätere Freigabe derselben Person). Neueste zuletzt. */
export function openChangeRequests(items: readonly { kind: string; author: string; state?: string; createdAt: string }[]): string[] {
  const last = new Map<string, { state: string; at: number }>();
  for (const i of items) {
    if (i.kind !== "review" || (i.state !== "changes_requested" && i.state !== "approved")) continue;
    const at = Date.parse(i.createdAt);
    const old = last.get(i.author);
    if (old === undefined || at >= old.at) last.set(i.author, { state: i.state, at });
  }
  return [...last].filter(([, v]) => v.state === "changes_requested").map(([author]) => author);
}
