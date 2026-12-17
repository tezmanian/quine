import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CheckRun, Id, Logger, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import { allOutside, changedPackages, classify, packagesOfRun, parsePackageDirs, type FailedRun } from "./ci-foreign.js";
import { failedTestNames, flakyNamesFor, type FailedTests } from "./flaky-names.js";
import type { FlakyTests } from "./flaky-tests.js";
import type { ReviewStats } from "./review-stats.js";
import type { LearningEvents } from "./learning-events.js";
import { findingLine, isInvalidReview, type ReviewAgent } from "./review-agent.js";
import { classifyDelta, deltaChanges, fetchOwnDiff } from "./review-delta.js";
import { MAX_EXCERPT, MAX_FAILURES, buildFailures, neutralizeLog, type Failure, type FailureInput } from "./ci-log.js";
import type { TrackerRegistry } from "./intake.js";
import { latestPullRequest, type PullRequestRef, type ScmEntry, type ScmRegistry } from "./pull-requests.js";
import { limitText, MAX_PENDING, MAX_REFS, MAX_REVIEW_TEXT } from "./quine-commands.js";
import { REGISTRY, type BoolSettingDef, type IntSettingDef, type SettingsService, type StringSettingDef } from "./settings.js";
import { withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";
import type { TaskWorkflow } from "./workflow.js";

/**
 * Rote CI im eigenen Pull Request selbst reparieren (Entscheidung 0022, Baustein A).
 *
 * `evaluate` läuft bei jeder Abfrage eines offenen PR von Quine (Branch `quine/<Aufgabe>`, siehe `PullRequests`), nur wenn das
 * SCM-Plugin `getChecks` hat. Ablauf je Kopf-Commit:
 *  1. je Lauf-Name zählt nur der neueste Check-Run (höchste ID); ausgewertet wird erst, wenn alle zählenden Läufe abgeschlossen sind;
 *  2. erster Fehlschlag: einmal `rerunFailedChecks`; danach erst wieder auswerten, wenn es neue Läufe gibt (IDs der Läufe vom
 *     Zeitpunkt des Neustarts stehen in `ci.json`) und alle neuen abgeschlossen sind;
 *  3. weiter rot: bis `ci.maxFixAttempts` (je Projekt) Reparatur-Jobs (`fix-requested` → `queued`, `fix` mit `kind: "ci"` im Payload);
 *  4. danach ein Kommentar „bitte ansehen“, einmal je Commit.
 *
 * Vorher (Fremd-Prüfung, `ci.foreignRerun`): Liegen ALLE roten Läufe außerhalb der vom PR geänderten Pakete (`ci.packageDirs`) und ist
 * derselbe Lauf auf dem letzten Commit des Standard-Branches grün, gibt es keine Reparatur: einmal `rerunFailedChecks` und ein Hinweis
 * im PR (Zustand `rerun-foreign`; die Wackler-Liste `flaky.json` zählt mit). Wird derselbe Lauf danach wieder rot, gilt die normale
 * Reparatur; ein zweiter Neustart je Commit findet nie statt. Fehlt dem SCM-Plugin eine Methode (`listPullRequestFiles`,
 * `getCommitChecks`) oder wirft es, bleibt es beim bisherigen Verhalten. `getBranchHead?(repoUrl, branch?)` ist (noch) nicht im SDK
 * (Vorschlag in inbox/): Fehlt sie, ist die Fremd-Prüfung nicht möglich: es bleibt beim bisherigen Verhalten (Neustart, danach Reparatur).
 *
 * Reihenfolge gegen Doppeltes: Erst der Merker in `<dataDir>/ci.json` (atomar), dann die Aktion. Stürzt der Server dazwischen ab,
 * fehlt höchstens ein Kommentar oder ein Neustart; nie läuft etwas doppelt. Ein Reparatur-Job geht nicht verloren: Der Merker
 * `pendingFix` bleibt, bis der Job vergeben ist, und die Umstellung nach `queued` wird bei der nächsten Abfrage nachgeholt.
 * Eine kaputte Datei gilt als „nichts gemerkt“ (mit Warnung). Nur der Server schreibt sie.
 */

/** Wartezeit nach dem Neustart, bis ohne neue Läufe trotzdem weitergemacht wird (Läufe gingen verloren oder der Neustart blieb aus). */
export const RERUN_WAIT_MS = 30 * 60_000;

const DELTA_SETTING = REGISTRY.find((e): e is BoolSettingDef => e.key === "review.deltaAfterMerge" && e.type === "bool");
const FOREIGN_SETTING = REGISTRY.find((e): e is BoolSettingDef => e.key === "ci.foreignRerun" && e.type === "bool");
const PACKAGE_DIRS_SETTING = REGISTRY.find((e): e is StringSettingDef => e.key === "ci.packageDirs" && e.type === "string");
const REVIEW_FIRST_SETTING = REGISTRY.find((e): e is BoolSettingDef => e.key === "fix.reviewFirst" && e.type === "bool");
const FIX_SETTING = REGISTRY.find((e): e is IntSettingDef => e.key === "ci.maxFixAttempts" && e.type === "int");
const MAX_RUNS_SETTING = REGISTRY.find((e): e is IntSettingDef => e.key === "fix.maxRuns" && e.type === "int");
const WAIT_SETTING = REGISTRY.find((e): e is IntSettingDef => e.key === "ci.noChecksWaitMinutes" && e.type === "int");

/** Höchstzahl gemerkter erstatteter Köpfe je Aufgabe */
const MAX_REFUNDED = 50;

/** Höchstzahl der Köpfe je Aufgabe, für die die roten Namen gemerkt werden (die ältesten fallen heraus) */
const MAX_RED_HEADS = 20;

/** GitHub liefert höchstens 3000 PR-Dateien; ab dieser Zahl ist die Liste möglicherweise abgeschnitten und der Vergleich nicht verlässlich. */
const MAX_RELIABLE_PR_FILES = 3000;
const failureSchema = z.object({ name: z.string(), url: z.string().optional(), log: z.string() });
const headShaSchema = z.string().regex(/^[0-9a-f]{40,64}$/, "Commit-ID (SHA) erwartet");
const repoIdSchema = z.string().min(1).max(100).optional();
const ciFixSchema = z.object({ kind: z.literal("ci"), repoId: repoIdSchema, attempt: z.number().int().min(1), headSha: headShaSchema, failures: z.array(failureSchema).max(MAX_FAILURES), reviewFindings: z.string().min(1).max(MAX_REVIEW_TEXT).optional() });
/** IDs der Aufträge (`/quine`-Kommentare), aus denen der Job entstand; nur für das Aufräumen nach einem Absturz (Entscheidung 0027, B) */
const orderIdsSchema = z.array(z.string().max(200)).max(MAX_PENDING).optional();
const conflictFixSchema = z.object({ kind: z.literal("conflict"), repoId: repoIdSchema, attempt: z.number().int().min(1), headSha: headShaSchema, base: z.string().min(1).max(250), orderIds: orderIdsSchema });
/** Aufträge per `/quine`-Kommentar (Entscheidung 0027, B): `text` ist der gesammelte, entschärfte Auftragstext, `refs` Autor und Auszug je Kommentar */
const feedbackFixSchema = z.object({
  kind: z.literal("feedback"),
  repoId: repoIdSchema,
  attempt: z.number().int().min(1),
  headSha: headShaSchema,
  text: z.string().min(1).max(MAX_REVIEW_TEXT),
  refs: z.array(z.object({ author: z.string().max(200), excerpt: z.string().max(200) })).max(MAX_REFS),
  orderIds: orderIdsSchema,
});
/** Befunde des Review-Agenten (Entscheidung 0027, C): `text` sind nur die wichtigen Befunde, entschärft; `round` von `rounds` (`review.fixRounds`) */
const reviewAgentFixSchema = z.object({
  kind: z.literal("review-agent"),
  repoId: repoIdSchema,
  attempt: z.number().int().min(1),
  headSha: headShaSchema,
  text: z.string().min(1).max(MAX_REVIEW_TEXT),
  round: z.number().int().min(1),
  rounds: z.number().int().min(1),
});
/**
 * Der Nachbesserungsauftrag eines build-Jobs (`fix`, Entscheidung 0027): `kind` = `ci` (rote CI, Entscheidung 0022), `conflict`
 * (Merge-Konflikt mit dem Ziel-Branch) oder `feedback` (Aufträge per `/quine`-Kommentar bzw. Review) oder `review-agent` (wichtige Befunde des Review-Agenten). Ältere Daten (ci.json, Job-Payloads) haben kein `kind` und gelten als `ci`.
 */
export const fixSchema = z.preprocess((v) => (typeof v === "object" && v !== null && !Array.isArray(v) && !("kind" in v) ? { ...v, kind: "ci" } : v), z.discriminatedUnion("kind", [ciFixSchema, conflictFixSchema, feedbackFixSchema, reviewAgentFixSchema]));
/** Was der Nachbesserungs-Job im Payload bekommt (`fix`). */
export type Fix = z.infer<typeof fixSchema>;
export type CiFix = z.infer<typeof ciFixSchema>;
export type ConflictFix = z.infer<typeof conflictFixSchema>;
export type FeedbackFix = z.infer<typeof feedbackFixSchema>;
export type ReviewAgentFix = z.infer<typeof reviewAgentFixSchema>;

const commitSchema = z.object({
  state: z.enum(["rerun-requested", "repaired", "commented", "rerun-foreign", "cleared"]),
  /** Zeitpunkt des Neustarts (Uhr des Servers) */
  rerunAt: z.string().optional(),
  /** IDs aller Läufe, die beim Neustart schon sichtbar waren */
  seenRunIds: z.array(z.string()).optional(),
  /** Namen der roten Läufe beim Neustart (`rerun-requested`, `rerun-foreign`) */
  failedNames: z.array(z.string()).optional(),
  /** Der Neustart folgte auf einen Reparatur-Job ohne Änderung: Das Ergebnis (grün = Wackler) geht in PR und Ticket */
  noChange: z.boolean().optional(),
});
export const taskSchema = z.object({
  handledCommits: z.record(commitSchema).default({}),
  fixAttempts: z.number().int().min(0).default(0),
  /** Zähler aller automatischen Nachbesserungen der Aufgabe (CI und Konflikte; Entscheidung 0027, `fix.maxRuns`) */
  fixRuns: z.number().int().min(0).default(0),
  /** Läufe je Art (nur für die Meldung bei erreichter Grenze); fehlt in älteren Dateien (dann 0) */
  runsByKind: z.object({ conflict: z.number().int().min(0).default(0), ci: z.number().int().min(0).default(0), review: z.number().int().min(0).default(0) }).default({}),
  /** Köpfe, deren sauberer Konfliktlauf schon erstattet wurde (`fix.freeCleanMerges`; höchstens `MAX_REFUNDED`); gegen doppelte Erstattung */
  refundedHeads: z.array(z.string()).default([]),
  /** Konflikte: Kopf-Commit → Auftrag gestellt (`requested`) bzw. „bitte ansehen“ geschrieben (`commented`) */
  conflictHeads: z.record(z.enum(["requested", "commented"])).default({}),
  pendingFix: fixSchema.optional(),
  /** Kopf-Commit → Namen der roten Läufe, wie zuletzt gesehen (nur Namen, höchstens `MAX_RED_HEADS` Köpfe): Wird derselbe Kopf später grün (Neustart von außen), ist es ein Wackler */
  redHeads: z.record(z.array(z.string())).default({}),
  /** Kopf-Commit → Name des roten Laufs → Namen der fehlgeschlagenen Tests (aus den Annotations, beim ersten Blick gelesen); Läufe ohne Testnamen fehlen (dann zählt der Laufname) */
  redTests: z.record(z.record(z.array(z.string()))).default({}),
});
const stateSchema = z.object({ tasks: z.record(taskSchema).default({}) });
type State = z.infer<typeof stateSchema>;
export type TaskState = z.infer<typeof taskSchema>;
type CommitState = z.infer<typeof commitSchema>;

export interface CiRepairDeps {
  uow: UnitOfWork;
  workflow: TaskWorkflow;
  settings: Pick<SettingsService, "resolve">;
  trackers: TrackerRegistry;
  /** SCM-Plugins; für die Prüfung bei der Vergabe (`checkFix`). Ohne: keine Prüfung */
  scm?: Pick<ScmRegistry, "get">;
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Nur für Tests: andere Wartezeit nach dem Neustart */
  rerunWaitMs?: number;
  /** Liste bekannter Wackler; ohne sie wird nicht gezählt */
  flaky?: Pick<FlakyTests, "record">;
  /** Rohdaten für den Lernlauf (Entscheidung 0033): Ursachen roter CI und Aufträge aus dem PR; ohne: nichts */
  learning?: Pick<LearningEvents, "record">;
  /** Trefferquote der Reviews (Entscheidung 0033): rote CI nach einem Review ohne wichtige Befunde; ohne: nichts */
  stats?: Pick<ReviewStats, "noteCiRed">;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

/** Erste Zeile des Logs mit einem Hinweis auf den Fehler (sonst die erste nicht leere), gekürzt; der Rest passiert beim Festhalten. */
function firstErrorLine(log: string): string {
  const lines = log.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  return (lines.find((l) => /FAIL|Error|error TS|✘|##\[error\]/.test(l)) ?? lines[0] ?? "").slice(0, 200);
}

/** IDs vergleichen wie Zahlen (GitHub vergibt aufsteigende IDs), ohne bei langen Ziffernfolgen zu runden. */
function compareIds(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Je Lauf-Name nur der neueste Check-Run (höchste ID). */
export function latestRuns(runs: readonly CheckRun[]): CheckRun[] {
  const byName = new Map<string, CheckRun>();
  for (const run of runs) {
    const old = byName.get(run.name);
    if (!old || compareIds(run.id, old.id) > 0) byName.set(run.name, run);
  }
  return [...byName.values()];
}

/** Schlüssel eines Kopf-Commits: bei Gruppen (mehrere Repos) `<repoId>:<sha>`, sonst nur die SHA (gleiche SHAs in zwei Repos kollidieren nicht) */
export const headKey = (headSha: string, repoId?: string): string => (repoId === undefined ? headSha : `${repoId}:${headSha}`);

/** Art der Nachbesserung → Zähler in `runsByKind` (Aufträge per Kommentar zählen nicht) */
const RUN_KIND: Record<string, "conflict" | "ci" | "review" | undefined> = { ci: "ci", conflict: "conflict", "review-agent": "review" };

const isFailure = (run: CheckRun): boolean => run.status === "completed" && (run.conclusion === "failure" || run.conclusion === "timed_out");

/** Zusatzmethode, die (noch) nicht im SDK steht (Vorschlag in inbox/2026-12-11-sdk-compare-commits.md): geänderte Dateien zwischen zwei Commits */
type WithCompare = { compareCommits?: (repoUrl: string, base: string, head: string) => Promise<string[]> };

/** Zusatzmethode, die (noch) nicht im SDK steht (Vorschlag in inbox/2026-12-10-ci-wackler-main-kopf.md) */
type WithBranchHead = { getBranchHead?: (repoUrl: string, branch?: string) => Promise<{ sha: string }> };

/** Was CiRepair vom Review-Agenten braucht; die Delta-Methoden (`review.deltaAfterMerge`) sind optional */
type ReviewPort = Pick<ReviewAgent, "noteForeignHead" | "lastReviewed" | "markReviewedUnchanged" | "prFiles" | "savePrFiles" | "openFindings" | "markAddressed" | "unaddressedNote"> & Partial<Pick<ReviewAgent, "noteCi" | "noteDeltaHead" | "prHunks" | "prMainHead" | "reviewFor" | "savePrHunks">>;
type Checking = ScmProvider & Required<Pick<ScmProvider, "getChecks">>;
const hasChecks = (scm: ScmProvider): scm is Checking => typeof scm.getChecks === "function";

export class CiRepair {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibvorgänge nacheinander */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly noChecksSince = new Map<string, number>();
  private readonly file: string;
  private readonly warnedStale = new Set<string>();
  private review: ReviewPort | undefined;

  constructor(private readonly deps: CiRepairDeps) {
    this.file = join(deps.dataDir, "ci.json");
  }

  /** Nur lesend (Export, Entscheidung 0024): der aktuelle Zustand der gegebenen Aufgaben aus `ci.json`; kaputte Datei = leer. */
  async exportState(taskIds: readonly Id[]): Promise<Record<Id, TaskState>> {
    await this.chain;
    const state = await this.load();
    const out: Record<Id, TaskState> = {};
    for (const id of taskIds) if (state.tasks[id] !== undefined) out[id] = structuredClone(state.tasks[id]);
    return out;
  }

  /** Schreibend (Import, Entscheidung 0024): ergänzt den Zustand neu übernommener Aufgaben; Vorhandenes bleibt. Über die Schreibkette, atomar. */
  async importState(entries: Record<Id, TaskState>): Promise<void> {
    if (Object.keys(entries).length === 0) return;
    await this.mutate((s) => {
      for (const [id, entry] of Object.entries(entries)) s.tasks[id] ??= structuredClone(taskSchema.parse(entry));
    });
  }

  // ---- Auswertung ------------------------------------------------------------

  /** Wertet die CI eines offenen PR aus. Fehler des SCM werfen (der Aufrufer warnt, die nächste Abfrage versucht es erneut). */
  async evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean, repoId?: string): Promise<void> {
    const scm = entry.scm;
    if (!hasChecks(scm)) return; // wie bisher
    if (task.status !== "in-review") return;

    const { headSha, runs } = await scm.getChecks(project.repoUrl, pr.number);
    const taskState = (await this.load()).tasks[task.id];

    // CI-Stand des Kopfes an den Review-Agenten melden (`review.waitForCi`); nur im Speicher, ändert nichts am Ablauf unten.
    const seen = latestRuns(runs);
    this.review?.noteCi?.(task.id, headSha, repoId, seen.length === 0 ? "none" : seen.some((r) => r.status !== "completed") ? "running" : "done", seen.filter((r) => r.status === "completed" && isFailure(r)).map((r) => r.name));

    // Ein Reparatur-Job war beschlossen, die Umstellung nach `queued` ist aber nicht angekommen (Absturz dazwischen): nachholen.
    const hk = headKey(headSha, repoId);
    if (taskState?.pendingFix && taskState.pendingFix.headSha === headSha && taskState.pendingFix.repoId === repoId) {
      await this.queueFix(task.id, taskState.pendingFix);
      return;
    }

    const counted = latestRuns(runs);
    if (counted.length === 0) {
      // Keine Checks (Workflows aus, oder der PR hat einen Konflikt, dann startet der Hoster keine): Der Review-Agent soll seine Befunde trotzdem
      // nachbessern lassen, sobald klar ist, dass nichts mehr kommt (Konflikt oder Frist `ci.noChecksWaitMinutes` abgelaufen).
      if (mergeable === false || this.noChecksExpired(task, project, hk)) await this.reportHead(scm, task, project, pr, headSha, repoId);
      return;
    }
    if (counted.some((r) => r.status !== "completed")) return; // erst auswerten, wenn alles durch ist
    await this.reportHead(scm, task, project, pr, headSha, repoId);
    const commit = taskState?.handledCommits[hk];

    const failed = counted.filter(isFailure);
    if (failed.length === 0) {
      // Grün (auch nach einem Neustart von außen, auch ohne neue Lauf-IDs): ein Kopf, der rot gesehen wurde und jetzt grün ist, ist ein Wackler.
      await this.onGreen(scm, task, project, pr, hk, headSha, counted, commit, taskState?.redHeads[hk], taskState?.redTests[hk]);
      return;
    }
    if (commit?.state === "repaired" || commit?.state === "commented" || commit?.state === "cleared") return;

    if (commit?.state === "rerun-requested" || commit?.state === "rerun-foreign") {
      const seen = new Set(commit.seenRunIds ?? []);
      const fresh = counted.filter((r) => !seen.has(r.id));
      if (fresh.length === 0) {
        const since = commit.rerunAt === undefined ? Number.NaN : Date.parse(commit.rerunAt);
        const waited = this.deps.now().getTime() - since;
        if (!(waited >= (this.deps.rerunWaitMs ?? RERUN_WAIT_MS))) return; // alte rote Läufe allein lösen keine Reparatur aus
        const key = `${task.id}:${hk}`;
        if (!this.warnedStale.has(key)) {
          this.warnedStale.add(key);
          this.deps.log.warn("Nach dem Neustart der CI sind keine neuen Läufe erschienen; es wird mit dem bisherigen Stand weitergemacht", { taskId: task.id, commit: headSha.slice(0, 12) });
        }
      }
    }

    // Der erste Blick auf einen roten Kopf: die Namen merken (für den Fall, dass ein Mensch die CI neu startet und sie grün wird)
    // Die Testnamen aus den Annotations vor jedem Neustart lesen (der Hoster ersetzt sie danach).
    const tests: FailedTests = commit === undefined || commit.state === "rerun-foreign" ? await failedTestNames(scm, project.repoUrl, failed, this.deps.log) : {};
    if (commit === undefined) await this.noteRed(task.id, hk, failed.map((r) => r.name), tests);

    // Fremde, wackelnde Tests: nicht reparieren (einmal neu starten, nur ohne bisherigen Neustart je Commit)
    if (commit === undefined || (commit.state === "rerun-foreign" && failed.some((r) => !(commit.failedNames ?? []).includes(r.name)))) {
      if ((await this.checkForeign(scm, task, project, pr, headSha, runs, failed, commit === undefined, repoId, tests)) === "handled") return;
    }

    if (commit === undefined && typeof scm.rerunFailedChecks === "function") {
      if (await this.requestRerun(scm, task, project, pr, headSha, runs, failed, repoId)) return;
    }
    // Echte Reparatur nötig (kein Fremd-/Wackler-Fall, kein offener Neustart); im Zweifel zählt es nicht: nach einem Fremd-Neustart wird nicht gezählt.
    if (commit?.state !== "rerun-foreign") await this.deps.stats?.noteCiRed(task.id, headSha, failed.map((r) => r.name));
    await this.repairOrComment(scm, task, project, pr, headSha, failed, commit, repoId);
  }

  /** Namen der roten Läufe eines Kopfs merken (einmal je Kopf; die ältesten Köpfe fallen heraus). */
  private async noteRed(taskId: Id, key: string, names: readonly string[], tests: FailedTests): Promise<void> {
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      if (t.redHeads[key] !== undefined) return;
      t.redHeads[key] = [...names];
      if (Object.keys(tests).length > 0) t.redTests[key] = tests;
      for (const old of Object.keys(t.redHeads).slice(0, Math.max(0, Object.keys(t.redHeads).length - MAX_RED_HEADS))) {
        delete t.redHeads[old];
        delete t.redTests[old];
      }
    });
  }

  /**
   * Alle zählenden Läufe sind grün. War der Kopf vorher rot (Neustart durch Quine oder von außen), ist das ein Wackler: Die roten Namen
   * kommen in die Liste (außer bei `rerun-foreign`: dort wurde schon beim Neustart gezählt). Folgte der Neustart auf einen Reparatur-Job ohne
   * Änderung, steht das Ergebnis im PR und im Ticket. Ein Kopf ohne bekannte rote Läufe bleibt unberührt.
   */
  private async onGreen(scm: Checking, task: Task, project: Project, pr: PullRequestRef, key: string, headSha: string, counted: readonly CheckRun[], commit: CommitState | undefined, red: readonly string[] | undefined, tests?: FailedTests): Promise<void> {
    if (commit?.state === "cleared") return;
    let known: readonly string[] = []; // bei `rerun-foreign` schon gezählt
    if (commit === undefined) known = red ?? [];
    else if (commit.state === "rerun-requested") known = commit.failedNames ?? [];
    else if (commit.state === "repaired" || commit.state === "commented") known = commit.failedNames ?? red ?? [];
    const now = new Set(counted.map((r) => r.name));
    const names = known.filter((n) => now.has(n));
    if (commit === undefined && red === undefined) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, task.id);
      const c = t.handledCommits[key];
      if (c) c.state = "cleared";
      delete t.redHeads[key];
      delete t.redTests[key];
    });
    if (names.length === 0) return;
    await this.deps.flaky?.record(project.id, flakyNamesFor(names, tests));
    if (commit?.noChange === true) {
      const list = names.slice(0, 10).map((n) => `\`${neutralizeLog(n).replace(/[`\r\n]/g, " ").slice(0, 100)}\``).join(", ");
      const text = `CI nach Neustart grün, Reparaturlauf ohne Änderung, als Wackler erfasst: ${list}. (Commit ${headSha.slice(0, 12)})`;
      await this.noteInPr(scm, task, pr, project, text);
      await this.noteInTicket(task, project, text);
    }
  }

  /** Merkt sich im Speicher, seit wann für den Kopf keine Checks erscheinen; `true`, wenn die Frist abgelaufen ist (ein Neustart beginnt die Frist neu). */
  private noChecksExpired(task: Task, project: Project, headKeyValue: string): boolean {
    const key = `${task.id}:${headKeyValue}`;
    const now = this.deps.now().getTime();
    const first = this.noChecksSince.get(key);
    if (first === undefined) {
      this.noChecksSince.set(key, now);
      return false;
    }
    const minutes = WAIT_SETTING ? this.deps.settings.resolve(WAIT_SETTING, project.id).value : 30;
    return now - first >= minutes * 60_000;
  }

  /** `ReviewAgent` entsteht nach diesem Dienst und wird nachgereicht (kein Zyklus). */
  setReview(review: ReviewPort | undefined): void {
    this.review = review;
  }

  /**
   * Fertige CI am Kopf: Wurde der Kopf nicht von einem Lauf von Quine gepusht (Mensch, Konfliktlösung, Merge von main), ist er dem
   * Review-Agenten noch unbekannt. Dann vormerken (einmal je Commit), außer er bringt keine Änderung an den Dateien des PR (Merge von
   * main): dann gilt er ohne Review als geprüft. Fehler werden nur gewarnt; die CI-Auswertung läuft weiter.
   */
  private async reportHead(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, repoId?: string): Promise<void> {
    const review = this.review;
    // PR-Gruppe: die Köpfe der Repos kennt der Review-Agent aus der Gruppe selbst, kein „fremder Kopf“ je Mitglied
    if (!review || repoId !== undefined) return;
    try {
      const previous = await review.lastReviewed(task.id);
      let unchanged = false;
      const compare = (scm as WithCompare).compareCommits;
      // `review.deltaAfterMerge`: Der eigene Diff des PR entscheidet, nicht die Dateiliste. Ohne Patches oder bei Zweifeln gilt die Dateiliste (unten).
      if (previous !== undefined && previous !== headSha && typeof compare === "function" && DELTA_SETTING && this.deps.settings.resolve(DELTA_SETTING, project.id).value && (await this.deltaHead(scm, compare, review, task, project, pr, headSha, previous))) return;
      // Dateien, die der PR früher änderte und der Push löscht oder zurücknimmt, kennt listPullRequestFiles am neuen Kopf nicht mehr:
      // Darum zählt die Vereinigung mit dem gespeicherten Stand. Fehlt er, oder ist die Liste möglicherweise abgeschnitten, gilt: Review.
      let current: string[] | undefined;
      if (typeof scm.listPullRequestFiles === "function") {
        try {
          current = await scm.listPullRequestFiles(project.repoUrl, pr.number);
        } catch (error) {
          this.deps.log.warn("PR-Dateien für den Vergleich nicht lesbar", { taskId: task.id, message: message(error) });
        }
      }
      if (previous !== undefined && previous !== headSha && typeof compare === "function" && current !== undefined) {
        const stored = await review.prFiles(task.id);
        if (stored !== undefined && current.length < MAX_RELIABLE_PR_FILES) {
          const changed = await compare.call(scm, project.repoUrl, previous, headSha);
          const own = new Set([...current, ...stored]);
          unchanged = !changed.some((f) => own.has(f));
          if (unchanged) await review.savePrFiles(task.id, [...own]);
        }
      }
      const short = headSha.slice(0, 12);
      if (unchanged && previous !== undefined) {
        if (!(await review.markReviewedUnchanged(task.id, headSha, previous))) return;
        this.deps.log.info("Fremder Push ohne Änderung am PR: kein Review nötig", { taskId: task.id, commit: short });
        await this.noteReview(scm, task, project, pr, `Fremder Push ohne Änderung an den Dateien des PR, kein Review nötig. (Commit ${short})`);
        return;
      }
      if (current !== undefined) {
        const stored = (await review.prFiles(task.id)) ?? [];
        await review.savePrFiles(task.id, previous !== undefined && previous !== headSha ? [...current, ...stored] : current);
      }
      if (!(await review.noteForeignHead(task.id, headSha))) return;
      this.deps.log.info("Review für fremden Push angestoßen", { taskId: task.id, commit: short });
      await this.noteReview(scm, task, project, pr, `Review für fremden Push angestoßen (Commit ${short})`);
    } catch (error) {
      this.deps.log.warn("Review für fremden Push konnte nicht angestoßen werden", { taskId: task.id, message: message(error) });
    }
  }

  /**
   * `review.deltaAfterMerge`: Vergleicht den eigenen Diff des PR am neuen Kopf mit dem gemerkten Stand beim zuletzt geprüften Kopf
   * `previous`: unverändert = kein Review, nur in Konfliktstellen (Dateien, die auch main geändert hat) = Delta-Review, sonst volles
   * Review. `false`, wenn der Diff nicht zu haben ist (Plugin ohne Patches, gekürzt, Fehler, kein gemerkter Stand): dann entscheidet
   * die Dateiliste wie bisher. PR-Gruppen kommen nie hierher (`reportHead` kehrt dort vorher zurück).
   */
  private async deltaHead(scm: Checking, compare: NonNullable<WithCompare["compareCommits"]>, review: ReviewPort, task: Task, project: Project, pr: PullRequestRef, headSha: string, previous: string): Promise<boolean> {
    if (!review.prHunks || !review.prMainHead || !review.savePrHunks || !review.noteDeltaHead || !review.reviewFor) return false;
    let own: Awaited<ReturnType<typeof fetchOwnDiff>>;
    let stored: Awaited<ReturnType<NonNullable<typeof review.prHunks>>>;
    let mainFiles: Set<string>;
    let newMain: string;
    try {
      stored = await review.prHunks(task.id, previous);
      if (stored === undefined) return false;
      own = await fetchOwnDiff(scm, project.repoUrl, pr.number, headSha);
      if (own === undefined) return false;
      // Main-Seite: Dateien, die main seit dem Stand beim letzten Review änderte. Der Vergleich der PR-Köpfe wäre falsch: er enthielte auch eigene Änderungen.
      const getHead = (scm as WithBranchHead).getBranchHead;
      const oldMain = await review.prMainHead(task.id, previous);
      if (oldMain === undefined || typeof getHead !== "function") return false;
      newMain = (await getHead.call(scm, project.repoUrl)).sha;
      mainFiles = new Set(oldMain === newMain ? [] : await compare.call(scm, project.repoUrl, oldMain, newMain));
    } catch (error) {
      this.deps.log.warn("Eigener Diff des PR für den Delta-Vergleich nicht lesbar", { taskId: task.id, message: message(error) });
      return false;
    }
    const known = (await review.prFiles(task.id)) ?? [];
    await review.savePrFiles(task.id, [...known, ...Object.keys(own.hunks)]);
    const cls = classifyDelta(stored, own.hunks, mainFiles);
    const short = headSha.slice(0, 12);
    // Ein Ergebnis für `previous` muss es geben (sonst bliebe ein übernommener oder Delta-Kopf ungeprüft): dann volles Review
    const found = cls.kind === "full" ? undefined : await review.reviewFor(task.id, previous);
    const prior = found && !isInvalidReview(found) ? found : undefined;
    if (cls.kind === "unchanged" && prior) {
      await review.savePrHunks(task.id, headSha, own.hunks, newMain);
      if (!(await review.markReviewedUnchanged(task.id, headSha, previous))) return true;
      this.deps.log.info("Fremder Push ohne Änderung am eigenen Diff: kein Review nötig", { taskId: task.id, commit: short });
      await this.noteReview(scm, task, project, pr, `Fremder Push (z. B. Merge von main) ohne Änderung am eigenen Diff des PR, kein Review nötig; das letzte Ergebnis gilt. (Commit ${short})`);
      return true;
    }
    if (cls.kind === "conflict-only" && prior && (await review.noteDeltaHead(task.id, headSha, previous, deltaChanges(own.diff, cls.files, stored)))) {
      this.deps.log.info("Delta-Review für fremden Push angestoßen", { taskId: task.id, commit: short, dateien: cls.files.length });
      await this.noteReview(scm, task, project, pr, `Delta-Review angestoßen: Der eigene Diff des PR hat sich nur an Konfliktstellen geändert (${cls.files.length} ${cls.files.length === 1 ? "Datei" : "Dateien"}); geprüft werden nur diese Stellen, das letzte volle Review gilt weiter. (Commit ${short})`);
      return true;
    }
    if (!(await review.noteForeignHead(task.id, headSha))) return true;
    this.deps.log.info("Review für fremden Push angestoßen (eigener Diff geändert)", { taskId: task.id, commit: short });
    await this.noteReview(scm, task, project, pr, `Volles Review für fremden Push angestoßen: Der eigene Code des PR hat sich geändert. (Commit ${short})`);
    return true;
  }

  /** Vermerk im PR (die Timeline der Aufgabe kennt kein Ereignis ohne Statuswechsel); ein Fehler ist nur eine Warnung. */
  private async noteReview(scm: Checking, task: Task, project: Project, pr: PullRequestRef, text: string): Promise<void> {
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "review-foreign", task.id));
    } catch (error) {
      this.deps.log.warn("Vermerk zum fremden Push konnte nicht in den PR geschrieben werden", { taskId: task.id, message: message(error) });
    }
  }

  /** Erster Fehlschlag: Merker, dann Neustart. `true`, wenn der Neustart läuft; `false`, wenn er nicht möglich ist (weiter mit Reparatur). */
  private async requestRerun(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, runs: readonly CheckRun[], failed: readonly CheckRun[], repoId?: string): Promise<boolean> {
    await this.mutate((s) => {
      const t = this.taskOf(s, task.id);
      t.handledCommits[headKey(headSha, repoId)] = { state: "rerun-requested", rerunAt: this.deps.now().toISOString(), seenRunIds: runs.map((r) => r.id), failedNames: failed.map((r) => r.name) };
    });
    try {
      await scm.rerunFailedChecks?.(project.repoUrl, pr.number);
    } catch (error) {
      const forbidden = (error as { status?: unknown }).status === 403;
      if (forbidden) {
        // Kein Recht „Actions: Read and write“: kein Neustart, die Reparatur kommt ohne ihn.
        this.deps.log.warn("CI kann nicht neu gestartet werden (Token ohne Actions-Recht); es wird direkt repariert", { taskId: task.id, message: message(error) });
        await this.mutate((s) => {
          delete this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)];
        });
        return false;
      }
      // Sonst: Merker zurücknehmen, die nächste Abfrage versucht es erneut. Gelingt das Zurücknehmen nicht, wartet die Auswertung `RERUN_WAIT_MS`.
      await this.mutate((s) => {
        delete this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)];
      }).catch(() => undefined);
      throw error;
    }
    // Ein Ereignis im Verlauf der Aufgabe gibt es im SDK nicht (kein Status ändert sich): Log und Merker (`rerunAt`) in ci.json.
    this.deps.log.info("CI ist rot: fehlgeschlagene Läufe werden einmal neu gestartet", { taskId: task.id, pr: pr.number, commit: headSha.slice(0, 12) });
    return true;
  }

  /**
   * Fremd-Prüfung (siehe Kopfkommentar). `handled`: Der Commit ist behandelt (Hinweis geschrieben, ggf. neu gestartet), keine Reparatur.
   * `own`: normales Verhalten. Merker zuerst, dann Neustart, dann Hinweis.
   */
  private async checkForeign(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, runs: readonly CheckRun[], failed: readonly CheckRun[], allowRerun: boolean, repoId?: string, tests?: FailedTests): Promise<"handled" | "own"> {
    if (!FOREIGN_SETTING || !this.deps.settings.resolve(FOREIGN_SETTING, project.id).value) return "own";
    const key = `${project.id}:foreign`;
    const warnOnce = (text: string, extra: Record<string, unknown> = {}): void => {
      if (this.warnedStale.has(key)) return;
      this.warnedStale.add(key);
      this.deps.log.warn(text, { taskId: task.id, ...extra });
    };
    if (typeof scm.listPullRequestFiles !== "function" || typeof scm.getCommitChecks !== "function") {
      warnOnce("Fremd-Prüfung der roten CI nicht möglich: dem SCM-Plugin fehlt listPullRequestFiles oder getCommitChecks");
      return "own";
    }
    let candidates: FailedRun[];
    try {
      const dirs = parsePackageDirs(PACKAGE_DIRS_SETTING ? this.deps.settings.resolve(PACKAGE_DIRS_SETTING, project.id).value : "");
      const changed = changedPackages(await scm.listPullRequestFiles(project.repoUrl, pr.number), dirs);
      const logs = await this.collectLogs(scm, project, failed);
      candidates = failed.map((r) => ({ name: r.name, packages: packagesOfRun(r.name, logs.find((l) => l.name === r.name)?.log ?? "", dirs) }));
      if (!allOutside(candidates, changed)) return "own";
      // Ab hier ist es ein Fremd-Kandidat; Läufe auf main prüfen
      const getHead = (scm as WithBranchHead).getBranchHead;
      if (typeof getHead !== "function") {
        warnOnce("Fremd-Prüfung der roten CI nicht möglich: dem SCM-Plugin fehlt getBranchHead (Kopf des Standard-Branches); es gilt das bisherige Verhalten");
        return "own";
      }
      const head = await getHead.call(scm, project.repoUrl);
      const mainRuns = await scm.getCommitChecks(project.repoUrl, head.sha);
      if (classify(candidates, changed, mainRuns) !== "foreign") return "own";
    } catch (error) {
      warnOnce("Fremd-Prüfung der roten CI ist gescheitert; es gilt das bisherige Verhalten", { message: message(error) });
      return "own";
    }

    const names = failed.map((r) => r.name);
    const list = names.slice(0, 10).map((n) => `\`${neutralizeLog(n).replace(/[`\r\n]/g, " ").slice(0, 100)}\``).join(", ");
    const canRerun = allowRerun && typeof scm.rerunFailedChecks === "function";
    if (!canRerun) {
      await this.skipWithNote(scm, task, project, pr, headSha, repoId, failed, tests, `Rot an ${list}, nicht Teil dieses PR${allowRerun ? "; Reparatur ausgelassen, CI-Neustart nicht möglich" : "; die CI wurde für diesen Commit schon einmal neu gestartet, Reparatur ausgelassen"}.`);
      return "handled";
    }
    await this.mutate((s) => {
      this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)] = { state: "rerun-foreign", rerunAt: this.deps.now().toISOString(), seenRunIds: runs.map((r) => r.id), failedNames: names };
    });
    try {
      await scm.rerunFailedChecks?.(project.repoUrl, pr.number);
    } catch (error) {
      if ((error as { status?: unknown }).status === 403) {
        this.deps.log.warn("CI kann nicht neu gestartet werden (Token ohne Actions-Recht); die Reparatur wird ausgelassen", { taskId: task.id, message: message(error) });
        await this.skipWithNote(scm, task, project, pr, headSha, repoId, failed, tests, `Rot an ${list}, nicht Teil dieses PR; Reparatur ausgelassen (CI-Neustart nicht erlaubt).`);
        return "handled";
      }
      await this.mutate((s) => {
        delete this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)];
      }).catch(() => undefined);
      throw error;
    }
    this.deps.log.info("CI ist an fremden Paketen rot: keine Reparatur, fehlgeschlagene Läufe werden einmal neu gestartet", { taskId: task.id, pr: pr.number, commit: headSha.slice(0, 12) });
    await this.deps.flaky?.record(project.id, flakyNamesFor(names, tests));
    await this.noteInPr(scm, task, pr, project, `Rot an ${list}, nicht Teil dieses PR, CI neu gestartet. (Commit ${headSha.slice(0, 12)})`);
    return "handled";
  }

  /** Commit als behandelt merken (`commented`), dann Hinweis; die Wackler-Liste zählt mit. */
  private async skipWithNote(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, repoId: string | undefined, failed: readonly CheckRun[], tests: FailedTests | undefined, text: string): Promise<void> {
    await this.mutate((s) => {
      this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)] = { state: "commented", failedNames: failed.map((r) => r.name) };
    });
    await this.deps.flaky?.record(project.id, flakyNamesFor(failed.map((r) => r.name), tests));
    await this.noteInPr(scm, task, pr, project, `${text} (Commit ${headSha.slice(0, 12)})`);
  }

  /** Hinweis im PR; ein Fehler dabei ist kein Grund, die Auswertung abzubrechen (der Merker steht schon). */
  private async noteInPr(scm: Checking, task: Task, pr: PullRequestRef, project: Project, text: string): Promise<void> {
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "ci-foreign", task.id));
    } catch (error) {
      this.deps.log.warn("Hinweis zur fremden roten CI konnte nicht in den PR geschrieben werden", { taskId: task.id, message: message(error) });
    }
  }

  private async repairOrComment(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, failed: readonly CheckRun[], previous?: CommitState, repoId?: string): Promise<void> {
    // Ein früherer Neustart bleibt im Merker (`rerunAt`, `failedNames`): höchstens ein Neustart je Kopf, auch nach einem Reparatur-Job ohne Änderung.
    const carry = { ...(previous?.rerunAt === undefined ? {} : { rerunAt: previous.rerunAt }), failedNames: previous?.failedNames ?? failed.map((r) => r.name) };
    const max = FIX_SETTING ? this.deps.settings.resolve(FIX_SETTING, project.id).value : 2;
    if (max <= 0) return; // aus: weder Reparatur noch Kommentar
    const attempts = (await this.load()).tasks[task.id]?.fixAttempts ?? 0;

    if (attempts < max) {
      const failures = buildFailures(await this.collectLogs(scm, project, failed));
      // `fix.reviewFirst`: offene wichtige Befunde des Reviews gehen als Zusatzauftrag mit (Fremdtext: entschärft und gekürzt)
      const open = REVIEW_FIRST_SETTING && this.deps.settings.resolve(REVIEW_FIRST_SETTING, project.id).value ? await this.review?.openFindings(task.id, project.id, { fix: true }) ?? [] : [];
      const reviewFindings = open.length === 0 ? undefined : limitText(open.map(findingLine).join("\n"), MAX_REVIEW_TEXT);
      const fix: CiFix = { kind: "ci", ...(repoId === undefined ? {} : { repoId }), attempt: attempts + 1, headSha, failures, ...(reviewFindings === undefined ? {} : { reviewFindings }) };
      // Erst der Merker (Commit behandelt, Versuch gezählt, Auftrag gemerkt), dann die Umstellung nach `queued`.
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.handledCommits[headKey(headSha, repoId)] = { state: "repaired", ...carry };
        t.fixAttempts = fix.attempt;
        t.fixRuns += 1;
        t.runsByKind.ci += 1;
        t.pendingFix = fix;
      });
      if (open.length > 0) await this.review?.markAddressed(task.id, open).catch(() => undefined);
      this.deps.log.info("CI ist weiter rot: Reparatur-Job wird eingestellt", { taskId: task.id, versuch: fix.attempt, von: max, commit: headSha.slice(0, 12) });
      await this.queueFix(task.id, fix);
      return;
    }

    // Grenze erreicht: ein Kommentar je Commit. Erst der Merker, dann der Kommentar: Ein Absturz dazwischen lässt ihn höchstens ausfallen.
    await this.mutate((s) => {
      this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)] = { state: "commented", ...carry };
    });
    await this.comment(scm, task, project, pr, headSha, attempts, failed, repoId);
  }

  /** `fix-requested` (`in-review` → `queued`, Plan bleibt freigegeben); verboten (nicht mehr `in-review`) = keine Änderung. */
  async queueFix(taskId: Id, fix: Fix): Promise<void> {
    const reason = fix.kind === "ci" ? `CI rot, Reparatur ${fix.attempt}` : fix.kind === "feedback" ? "Auftrag aus dem Pull Request, Nachbesserung" : fix.kind === "review-agent" ? `Befunde des Review-Agenten, Nachbesserung ${fix.attempt}` : `Merge-Konflikt mit ${fix.base}, Nachbesserung ${fix.attempt}`;
    const moved = await this.deps.uow.run((tx, out) => this.deps.workflow.tryApply(tx, taskId, "fix-requested", out, reason));
    if (moved) await this.learn(taskId, fix);
  }

  /** Rohdaten für den Lernlauf: Ursache der roten CI bzw. Auftrag aus dem PR. Befunde des Review-Agenten hält dieser selbst fest. Wirft nie. */
  private async learn(taskId: Id, fix: Fix): Promise<void> {
    try {
      const learning = this.deps.learning;
      if (!learning || (fix.kind !== "ci" && fix.kind !== "feedback")) return;
      const task = await this.deps.uow.read.tasks.get(taskId);
      if (!task) return;
      if (fix.kind === "feedback") {
        await learning.record(task.projectId, { source: "feedback", text: `Auftrag im Pull Request: ${fix.text}`, ref: { taskId } });
        return;
      }
      const causes = fix.failures.map((f) => `${f.name}: ${firstErrorLine(f.log)}`).join(" | ");
      await learning.record(task.projectId, { source: "ci", text: `CI rot, Reparatur nötig: ${causes}`, ref: { taskId } });
    } catch (error) {
      this.deps.log.warn("Rohdaten für den Lernlauf konnten nicht festgehalten werden", { taskId, message: message(error) });
    }
  }

  /** Der gemerkte Zustand einer Aufgabe (Kopie), für den Konflikt-Auslöser. */
  async taskState(taskId: Id): Promise<TaskState | undefined> {
    const t = (await this.load()).tasks[taskId];
    return t === undefined ? undefined : structuredClone(t);
  }

  /**
   * Wird für den roten Kopf noch eine Reparatur erwartet (`review.waitForCi` = `green` wartet darauf)? `false`, wenn keine mehr kommt:
   * Aufgabe nicht in der Prüfung, `ci.maxFixAttempts` = 0, Versuche oder `fix.maxRuns` ausgeschöpft, Kopf kommentiert oder
   * schon grün (`cleared`), fremde/wackelnde Tests (`rerun-foreign`) oder Reparaturlauf ohne Änderung.
   */
  async repairExpected(task: Pick<Task, "id" | "projectId" | "status">, headSha: string, repoId?: string): Promise<boolean> {
    if (task.status !== "in-review") return false;
    const max = FIX_SETTING ? this.deps.settings.resolve(FIX_SETTING, task.projectId).value : 2;
    if (max <= 0) return false;
    const t = (await this.load()).tasks[task.id];
    const commit = t?.handledCommits[headKey(headSha, repoId)];
    if (commit?.state === "commented" || commit?.state === "cleared" || commit?.state === "rerun-foreign") return false;
    if (commit?.state === "repaired" && commit.noChange === true) return false;
    if ((t?.fixAttempts ?? 0) >= max) return false;
    const maxRuns = MAX_RUNS_SETTING ? this.deps.settings.resolve(MAX_RUNS_SETTING, task.projectId).value : 6;
    return (t?.fixRuns ?? 0) < maxRuns;
  }

  /** Ändert den Zustand einer Aufgabe atomar über die Schreibkette (nur der Server schreibt `ci.json`). */
  updateTask(taskId: Id, fn: (task: TaskState) => void): Promise<void> {
    return this.mutate((s) => fn(this.taskOf(s, taskId)));
  }

  /** Log-Auszüge der ersten Läufe; ein nicht lesbares Log ist kein Grund, die Reparatur abzubrechen. */
  private async collectLogs(scm: Checking, project: Project, failed: readonly CheckRun[]): Promise<FailureInput[]> {
    const inputs: FailureInput[] = [];
    for (const run of failed.slice(0, MAX_FAILURES)) {
      let log = "(Das Log des Laufs war nicht lesbar.)";
      if (typeof scm.getCheckLog === "function") {
        try {
          log = await scm.getCheckLog(project.repoUrl, run.id, { maxBytes: MAX_EXCERPT * 4 });
        } catch (error) {
          this.deps.log.warn("Log eines fehlgeschlagenen CI-Laufs konnte nicht geladen werden", { check: run.id, message: message(error) });
        }
      }
      inputs.push({ name: run.name, url: run.url, log });
    }
    return inputs;
  }

  private async comment(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, attempts: number, failed: readonly CheckRun[], repoId?: string): Promise<void> {
    const names = failed.slice(0, 10).map((r) => `\`${neutralizeLog(r.name).replace(/[`\r\n]/g, " ").slice(0, 100)}\``).join(", ");
    const note = await this.review?.unaddressedNote(task.id, project.id).catch(() => "") ?? "";
    const text = `CI ist nach ${attempts} Reparaturen weiter rot, bitte ansehen. (Commit ${headSha.slice(0, 12)}; fehlgeschlagen: ${names})${note}`;
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "ci-failed", task.id));
    } catch (error) {
      // Der Kommentar ist nicht angekommen: Merker zurücknehmen, die nächste Abfrage versucht es erneut.
      await this.mutate((s) => {
        delete this.taskOf(s, task.id).handledCommits[headKey(headSha, repoId)];
      }).catch(() => undefined);
      throw error;
    }
    await this.noteInTicket(task, project, text, "ci-failed");
  }

  /** Kommentar im Ticket (nur bei Aufgaben aus einem Tracker mit Kommentarrecht); ein Fehler ist nur eine Warnung. */
  private async noteInTicket(task: Task, project: Project, text: string, art = "ci"): Promise<void> {
    const externalId = task.source.kind === "tracker" ? task.source.externalId : undefined;
    const tracker = project.trackerPlugin ? this.deps.trackers.get(project.trackerPlugin) : undefined;
    if (!tracker || externalId === undefined) return;
    try {
      await tracker.comment(externalId, withMarker(text, art, task.id));
    } catch (error) {
      this.deps.log.warn("Kommentar im Ticket zur roten CI konnte nicht geschrieben werden", { taskId: task.id, message: message(error) });
    }
  }

  /**
   * Ein Reparatur-Job der CI hat nichts geändert (`fixOutcome: up-to-date`, kein Fehlschlag): Der Versuch wird zurückgenommen und die CI
   * genau einmal je Kopf-Commit neu gestartet (Merker `rerun-requested` mit `noChange`). Wird sie grün, zählt `evaluate` den Wackler und
   * schreibt das Ergebnis in PR und Ticket; wird sie wieder rot, greift die normale Reparatur (`ci.maxFixAttempts`). Ist der Neustart nicht
   * möglich (Methode fehlt, 403, Fehler) oder gab es für den Kopf schon einen, gibt es einen Kommentar „bitte ansehen“ (`commented`, der
   * Versuch bleibt gezählt). Läuft nach dem Abschluss des Jobs; Fehler wirft der Aufrufer nur als Warnung.
   */
  async afterNoChange(taskId: Id, fix: { kind: string; headSha: string; attempt: number; repoId?: string | undefined }): Promise<void> {
    if (fix.kind !== "ci") return;
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    const project = task ? await read.projects.get(task.projectId) : undefined;
    const entry = project ? this.deps.scm?.get(project.scmPlugin) : undefined;
    const pr = latestPullRequest(await read.runs.list({ taskId }));
    if (!task || !project || !entry || !pr || !hasChecks(entry.scm)) {
      this.deps.log.info("Reparatur der CI ohne Änderung: PR oder SCM-Plugin nicht verfügbar, nichts weiter", { taskId });
      return;
    }
    const scm = entry.scm;
    const short = fix.headSha.slice(0, 12);
    const state = (await this.load()).tasks[taskId];
    const previous = state?.handledCommits[headKey(fix.headSha, fix.repoId)];
    const names = previous?.failedNames ?? state?.redHeads[headKey(fix.headSha, fix.repoId)] ?? [];
    const list = names.slice(0, 10).map((n) => `\`${neutralizeLog(n).replace(/[`\r\n]/g, " ").slice(0, 100)}\``).join(", ");

    /** Kein Neustart: Kommentar „bitte ansehen“ im PR und im Ticket; der Versuch bleibt gezählt. */
    const giveUp = async (why: string): Promise<void> => {
      await this.mutate((s) => {
        this.taskOf(s, taskId).handledCommits[headKey(fix.headSha, fix.repoId)] = { ...(previous ?? {}), state: "commented", failedNames: names };
      });
      const text = `CI weiter rot, die Reparatur fand nichts zu ändern (${why}), bitte ansehen. (Commit ${short}${list === "" ? "" : `; fehlgeschlagen: ${list}`})`;
      try {
        await scm.comment(project.repoUrl, pr.number, withMarker(text, "ci-failed", taskId));
      } catch (error) {
        this.deps.log.warn("Kommentar zur Reparatur ohne Änderung konnte nicht in den PR geschrieben werden", { taskId, message: message(error) });
      }
      await this.noteInTicket(task, project, text, "ci-failed");
    };

    if (previous?.rerunAt !== undefined) return giveUp("die CI wurde für diesen Commit schon einmal neu gestartet");
    if (typeof scm.rerunFailedChecks !== "function") return giveUp("die CI lässt sich nicht neu starten");

    let current: { headSha: string; runs: CheckRun[] };
    try {
      current = await scm.getChecks(project.repoUrl, pr.number);
    } catch (error) {
      this.deps.log.warn("Checks nach der Reparatur ohne Änderung nicht lesbar", { taskId, message: message(error) });
      return giveUp("die CI ist nicht lesbar");
    }
    const counted = latestRuns(current.runs);
    const rollBack = (t: TaskState): void => {
      if (t.pendingFix?.attempt === fix.attempt) delete t.pendingFix;
      if (t.fixAttempts >= fix.attempt) {
        t.fixAttempts = Math.max(0, t.fixAttempts - 1);
        t.fixRuns = Math.max(0, t.fixRuns - 1);
        t.runsByKind.ci = Math.max(0, t.runsByKind.ci - 1);
      }
    };
    if (current.headSha !== fix.headSha) {
      // Der Kopf hat sich bewegt: der neue Kopf wird ganz normal ausgewertet.
      await this.mutate((s) => rollBack(this.taskOf(s, taskId)));
      return;
    }
    const completed = counted.filter((r) => r.status === "completed");
    const failedNow = counted.filter(isFailure);
    const rerunning = completed.length === counted.length && failedNow.length > 0;
    const marker: CommitState = { state: "rerun-requested", rerunAt: this.deps.now().toISOString(), seenRunIds: completed.map((r) => r.id), failedNames: names.length > 0 ? names : failedNow.map((r) => r.name), noChange: true };
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      rollBack(t);
      t.handledCommits[headKey(fix.headSha, fix.repoId)] = marker;
    });
    if (!rerunning) {
      // Die CI läuft schon neu oder ist inzwischen grün (Neustart von außen): kein eigener Neustart, `evaluate` wertet aus.
      this.deps.log.info("Reparatur der CI ohne Änderung: CI hat sich inzwischen geändert, kein Neustart nötig", { taskId, commit: short });
      return;
    }
    try {
      await scm.rerunFailedChecks(project.repoUrl, pr.number);
    } catch (error) {
      this.deps.log.warn("CI konnte nach der Reparatur ohne Änderung nicht neu gestartet werden", { taskId, message: message(error) });
      return giveUp((error as { status?: unknown }).status === 403 ? "CI-Neustart nicht erlaubt" : "CI-Neustart nicht möglich");
    }
    this.deps.log.info("Reparatur der CI ohne Änderung: fehlgeschlagene Läufe werden einmal neu gestartet", { taskId, pr: pr.number, commit: short });
    await this.noteInPr(scm, task, pr, project, `Die Reparatur der CI fand nichts zu ändern; die fehlgeschlagenen Läufe wurden einmal neu gestartet. (Commit ${short})`);
  }

  // ---- Reparatur-Job ----------------------------------------------------------

  /** Der gemerkte Reparaturauftrag der Aufgabe (für den Payload des build-Jobs), falls es einen gibt. */
  async pendingFor(taskId: Id): Promise<Fix | undefined> {
    return (await this.load()).tasks[taskId]?.pendingFix;
  }

  /** Räumt den Auftrag, nachdem der Job ihn im Payload hat. Idempotent über `attempt`. */
  async consume(taskId: Id, attempt: number): Promise<void> {
    const t = (await this.load()).tasks[taskId];
    if (t?.pendingFix?.attempt !== attempt) return;
    await this.mutate((s) => {
      const own = s.tasks[taskId];
      if (own?.pendingFix?.attempt === attempt) delete own.pendingFix;
    });
  }

  /**
   * Prüfung unmittelbar vor der Vergabe eines Reparatur-Jobs (`kind` `ci`): `obsolete`, wenn der Kopf des PR ein anderer ist, alle
   * zählenden Läufe grün sind oder für den Kopf gerade eine neue CI läuft. Nur bei gleichem Kopf, fertigen Läufen und mindestens
   * einem roten Lauf bleibt der Job. Fehler beim Lesen des SCM: Warnung, der Job bleibt (fail-open). Läuft nie in einer Transaktion.
   */
  async checkFix(task: Task, project: Project, fix: Fix, prNumber: number): Promise<"needed" | { obsolete: string }> {
    if (fix.kind !== "ci") return "needed";
    const scm = this.deps.scm?.get(project.scmPlugin)?.scm;
    if (!scm || !hasChecks(scm)) return "needed";
    try {
      const { headSha, runs } = await scm.getChecks(project.repoUrl, prNumber);
      if (headSha !== fix.headSha) return { obsolete: "Kopf des PR hat sich bewegt, Reparatur verworfen" };
      const counted = latestRuns(runs);
      if (counted.some((r) => r.status !== "completed")) return { obsolete: "Neue CI für den Kopf läuft, Reparatur verworfen" };
      if (!counted.some(isFailure)) return { obsolete: "CI des Kopfs inzwischen grün, Reparatur verworfen" };
      return "needed";
    } catch (error) {
      this.deps.log.warn("Checks vor der Vergabe der Reparatur nicht lesbar; der Job wird wie bisher vergeben", { taskId: task.id, message: message(error) });
      return "needed";
    }
  }

  /** Nimmt einen verworfenen Reparatur-Job zurück: Zähler, `pendingFix`, Merker des Kopfs. Idempotent über `attempt`. */
  async discardFix(taskId: Id, fix: Fix): Promise<void> {
    const t = (await this.load()).tasks[taskId];
    if (!t) return;
    if (t.pendingFix?.attempt !== fix.attempt && t.fixAttempts < fix.attempt) return; // schon zurückgenommen
    await this.mutate((s) => {
      const own = s.tasks[taskId];
      if (!own) return;
      if (own.pendingFix?.attempt === fix.attempt) delete own.pendingFix;
      if (own.fixAttempts >= fix.attempt) {
        own.fixAttempts = Math.max(0, own.fixAttempts - 1);
        own.fixRuns = Math.max(0, own.fixRuns - 1);
        const kind = RUN_KIND[fix.kind];
        if (kind !== undefined) own.runsByKind[kind] = Math.max(0, own.runsByKind[kind] - 1);
      }
      delete own.handledCommits[headKey(fix.headSha, fix.repoId)];
    });
  }

  /**
   * Ein Konfliktlauf hat main ohne Konfliktstellen eingemergt (`fix.freeCleanMerges`): Der Lauf zählt nicht gegen `fix.maxRuns`. Der Merker
   * `conflictHeads` bleibt (kein Dauerlauf je Kopf). Idempotent je Kopf-Commit; `true`, wenn erstattet wurde.
   */
  async refundRun(taskId: Id, fix: { kind: string; headSha: string; repoId?: string | undefined }): Promise<boolean> {
    if (fix.kind !== "conflict") return false;
    const hk = headKey(fix.headSha, fix.repoId);
    const t = (await this.load()).tasks[taskId];
    if (!t || t.fixRuns <= 0 || t.refundedHeads.includes(hk)) return false;
    await this.mutate((s) => {
      const own = this.taskOf(s, taskId);
      own.fixRuns = Math.max(0, own.fixRuns - 1);
      own.runsByKind.conflict = Math.max(0, own.runsByKind.conflict - 1);
      own.refundedHeads = [...own.refundedHeads, hk].slice(-MAX_REFUNDED);
    });
    return true;
  }

  // ---- Datei ------------------------------------------------------------------

  private taskOf(state: State, taskId: Id): TaskState {
    return (state.tasks[taskId] ??= { handledCommits: {}, fixAttempts: 0, fixRuns: 0, runsByKind: { conflict: 0, ci: 0, review: 0 }, refundedHeads: [], conflictHeads: {}, redHeads: {}, redTests: {} });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("ci.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("ci.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {} };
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

export type { Failure };
