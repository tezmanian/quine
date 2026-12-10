import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { CheckRun, Id, Logger, Project, ScmProvider, Task } from "@quine/plugin-sdk";
import { MAX_EXCERPT, MAX_FAILURES, buildFailures, neutralizeLog, type Failure, type FailureInput } from "./ci-log.js";
import type { TrackerRegistry } from "./intake.js";
import type { PullRequestRef, ScmEntry } from "./pull-requests.js";
import { MAX_PENDING, MAX_REFS, MAX_REVIEW_TEXT } from "./quine-commands.js";
import { REGISTRY, type IntSettingDef, type SettingsService } from "./settings.js";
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
 * Reihenfolge gegen Doppeltes: Erst der Merker in `<dataDir>/ci.json` (atomar), dann die Aktion. Stürzt der Server dazwischen ab,
 * fehlt höchstens ein Kommentar oder ein Neustart; nie läuft etwas doppelt. Ein Reparatur-Job geht nicht verloren: Der Merker
 * `pendingFix` bleibt, bis der Job vergeben ist, und die Umstellung nach `queued` wird bei der nächsten Abfrage nachgeholt.
 * Eine kaputte Datei gilt als „nichts gemerkt“ (mit Warnung). Nur der Server schreibt sie.
 */

/** Wartezeit nach dem Neustart, bis ohne neue Läufe trotzdem weitergemacht wird (Läufe gingen verloren oder der Neustart blieb aus). */
export const RERUN_WAIT_MS = 30 * 60_000;

const FIX_SETTING = REGISTRY.find((e): e is IntSettingDef => e.key === "ci.maxFixAttempts" && e.type === "int");

const failureSchema = z.object({ name: z.string(), url: z.string().optional(), log: z.string() });
const headShaSchema = z.string().regex(/^[0-9a-f]{40,64}$/, "Commit-ID (SHA) erwartet");
const ciFixSchema = z.object({ kind: z.literal("ci"), attempt: z.number().int().min(1), headSha: headShaSchema, failures: z.array(failureSchema).max(MAX_FAILURES) });
/** IDs der Aufträge (`/quine`-Kommentare), aus denen der Job entstand; nur für das Aufräumen nach einem Absturz (Entscheidung 0027, B) */
const orderIdsSchema = z.array(z.string().max(200)).max(MAX_PENDING).optional();
const conflictFixSchema = z.object({ kind: z.literal("conflict"), attempt: z.number().int().min(1), headSha: headShaSchema, base: z.string().min(1).max(250), orderIds: orderIdsSchema });
/** Aufträge per `/quine`-Kommentar (Entscheidung 0027, B): `text` ist der gesammelte, entschärfte Auftragstext, `refs` Autor und Auszug je Kommentar */
const feedbackFixSchema = z.object({
  kind: z.literal("feedback"),
  attempt: z.number().int().min(1),
  headSha: headShaSchema,
  text: z.string().min(1).max(MAX_REVIEW_TEXT),
  refs: z.array(z.object({ author: z.string().max(200), excerpt: z.string().max(200) })).max(MAX_REFS),
  orderIds: orderIdsSchema,
});
/** Befunde des Review-Agenten (Entscheidung 0027, C): `text` sind nur die wichtigen Befunde, entschärft; `round` von `rounds` (`review.fixRounds`) */
const reviewAgentFixSchema = z.object({
  kind: z.literal("review-agent"),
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
  state: z.enum(["rerun-requested", "repaired", "commented"]),
  /** Zeitpunkt des Neustarts (Uhr des Servers) */
  rerunAt: z.string().optional(),
  /** IDs aller Läufe, die beim Neustart schon sichtbar waren */
  seenRunIds: z.array(z.string()).optional(),
});
export const taskSchema = z.object({
  handledCommits: z.record(commitSchema).default({}),
  fixAttempts: z.number().int().min(0).default(0),
  /** Zähler aller automatischen Nachbesserungen der Aufgabe (CI und Konflikte; Entscheidung 0027, `fix.maxRuns`) */
  fixRuns: z.number().int().min(0).default(0),
  /** Konflikte: Kopf-Commit → Auftrag gestellt (`requested`) bzw. „bitte ansehen“ geschrieben (`commented`) */
  conflictHeads: z.record(z.enum(["requested", "commented"])).default({}),
  pendingFix: fixSchema.optional(),
});
const stateSchema = z.object({ tasks: z.record(taskSchema).default({}) });
type State = z.infer<typeof stateSchema>;
export type TaskState = z.infer<typeof taskSchema>;

export interface CiRepairDeps {
  uow: UnitOfWork;
  workflow: TaskWorkflow;
  settings: Pick<SettingsService, "resolve">;
  trackers: TrackerRegistry;
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Nur für Tests: andere Wartezeit nach dem Neustart */
  rerunWaitMs?: number;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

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

const isFailure = (run: CheckRun): boolean => run.status === "completed" && (run.conclusion === "failure" || run.conclusion === "timed_out");

type Checking = ScmProvider & Required<Pick<ScmProvider, "getChecks">>;
const hasChecks = (scm: ScmProvider): scm is Checking => typeof scm.getChecks === "function";

export class CiRepair {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibvorgänge nacheinander */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly warnedStale = new Set<string>();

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
      for (const [id, entry] of Object.entries(entries)) s.tasks[id] ??= structuredClone(entry);
    });
  }

  // ---- Auswertung ------------------------------------------------------------

  /** Wertet die CI eines offenen PR aus. Fehler des SCM werfen (der Aufrufer warnt, die nächste Abfrage versucht es erneut). */
  async evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef): Promise<void> {
    const scm = entry.scm;
    if (!hasChecks(scm)) return; // wie bisher
    if (task.status !== "in-review") return;

    const { headSha, runs } = await scm.getChecks(project.repoUrl, pr.number);
    const taskState = (await this.load()).tasks[task.id];

    // Ein Reparatur-Job war beschlossen, die Umstellung nach `queued` ist aber nicht angekommen (Absturz dazwischen): nachholen.
    if (taskState?.pendingFix && taskState.pendingFix.headSha === headSha) {
      await this.queueFix(task.id, taskState.pendingFix);
      return;
    }

    const counted = latestRuns(runs);
    if (counted.length === 0) return;
    if (counted.some((r) => r.status !== "completed")) return; // erst auswerten, wenn alles durch ist
    const commit = taskState?.handledCommits[headSha];
    if (commit?.state === "repaired" || commit?.state === "commented") return;

    if (commit?.state === "rerun-requested") {
      const seen = new Set(commit.seenRunIds ?? []);
      const fresh = counted.filter((r) => !seen.has(r.id));
      if (fresh.length === 0) {
        const since = commit.rerunAt === undefined ? Number.NaN : Date.parse(commit.rerunAt);
        const waited = this.deps.now().getTime() - since;
        if (!(waited >= (this.deps.rerunWaitMs ?? RERUN_WAIT_MS))) return; // alte rote Läufe allein lösen keine Reparatur aus
        const key = `${task.id}:${headSha}`;
        if (!this.warnedStale.has(key)) {
          this.warnedStale.add(key);
          this.deps.log.warn("Nach dem Neustart der CI sind keine neuen Läufe erschienen; es wird mit dem bisherigen Stand weitergemacht", { taskId: task.id, commit: headSha.slice(0, 12) });
        }
      }
    }

    const failed = counted.filter(isFailure);
    if (failed.length === 0) return; // grün (auch nach dem Neustart): erledigt

    if (commit === undefined && typeof scm.rerunFailedChecks === "function") {
      if (await this.requestRerun(scm, task, project, pr, headSha, runs)) return;
    }
    await this.repairOrComment(scm, task, project, pr, headSha, failed);
  }

  /** Erster Fehlschlag: Merker, dann Neustart. `true`, wenn der Neustart läuft; `false`, wenn er nicht möglich ist (weiter mit Reparatur). */
  private async requestRerun(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, runs: readonly CheckRun[]): Promise<boolean> {
    await this.mutate((s) => {
      const t = this.taskOf(s, task.id);
      t.handledCommits[headSha] = { state: "rerun-requested", rerunAt: this.deps.now().toISOString(), seenRunIds: runs.map((r) => r.id) };
    });
    try {
      await scm.rerunFailedChecks?.(project.repoUrl, pr.number);
    } catch (error) {
      const forbidden = (error as { status?: unknown }).status === 403;
      if (forbidden) {
        // Kein Recht „Actions: Read and write“: kein Neustart, die Reparatur kommt ohne ihn.
        this.deps.log.warn("CI kann nicht neu gestartet werden (Token ohne Actions-Recht); es wird direkt repariert", { taskId: task.id, message: message(error) });
        await this.mutate((s) => {
          delete this.taskOf(s, task.id).handledCommits[headSha];
        });
        return false;
      }
      // Sonst: Merker zurücknehmen, die nächste Abfrage versucht es erneut. Gelingt das Zurücknehmen nicht, wartet die Auswertung `RERUN_WAIT_MS`.
      await this.mutate((s) => {
        delete this.taskOf(s, task.id).handledCommits[headSha];
      }).catch(() => undefined);
      throw error;
    }
    // Ein Ereignis im Verlauf der Aufgabe gibt es im SDK nicht (kein Status ändert sich): Log und Merker (`rerunAt`) in ci.json.
    this.deps.log.info("CI ist rot: fehlgeschlagene Läufe werden einmal neu gestartet", { taskId: task.id, pr: pr.number, commit: headSha.slice(0, 12) });
    return true;
  }

  private async repairOrComment(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, failed: readonly CheckRun[]): Promise<void> {
    const max = FIX_SETTING ? this.deps.settings.resolve(FIX_SETTING, project.id).value : 2;
    if (max <= 0) return; // aus: weder Reparatur noch Kommentar
    const attempts = (await this.load()).tasks[task.id]?.fixAttempts ?? 0;

    if (attempts < max) {
      const failures = buildFailures(await this.collectLogs(scm, project, failed));
      const fix: CiFix = { kind: "ci", attempt: attempts + 1, headSha, failures };
      // Erst der Merker (Commit behandelt, Versuch gezählt, Auftrag gemerkt), dann die Umstellung nach `queued`.
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.handledCommits[headSha] = { state: "repaired" };
        t.fixAttempts = fix.attempt;
        t.fixRuns += 1;
        t.pendingFix = fix;
      });
      this.deps.log.info("CI ist weiter rot: Reparatur-Job wird eingestellt", { taskId: task.id, versuch: fix.attempt, von: max, commit: headSha.slice(0, 12) });
      await this.queueFix(task.id, fix);
      return;
    }

    // Grenze erreicht: ein Kommentar je Commit. Erst der Merker, dann der Kommentar: Ein Absturz dazwischen lässt ihn höchstens ausfallen.
    await this.mutate((s) => {
      this.taskOf(s, task.id).handledCommits[headSha] = { state: "commented" };
    });
    await this.comment(scm, task, project, pr, headSha, attempts, failed);
  }

  /** `fix-requested` (`in-review` → `queued`, Plan bleibt freigegeben); verboten (nicht mehr `in-review`) = keine Änderung. */
  async queueFix(taskId: Id, fix: Fix): Promise<void> {
    const reason = fix.kind === "ci" ? `CI rot, Reparatur ${fix.attempt}` : fix.kind === "feedback" ? "Auftrag aus dem Pull Request, Nachbesserung" : fix.kind === "review-agent" ? `Befunde des Review-Agenten, Nachbesserung ${fix.attempt}` : `Merge-Konflikt mit ${fix.base}, Nachbesserung ${fix.attempt}`;
    await this.deps.uow.run((tx, out) => this.deps.workflow.tryApply(tx, taskId, "fix-requested", out, reason));
  }

  /** Der gemerkte Zustand einer Aufgabe (Kopie), für den Konflikt-Auslöser. */
  async taskState(taskId: Id): Promise<TaskState | undefined> {
    const t = (await this.load()).tasks[taskId];
    return t === undefined ? undefined : structuredClone(t);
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

  private async comment(scm: Checking, task: Task, project: Project, pr: PullRequestRef, headSha: string, attempts: number, failed: readonly CheckRun[]): Promise<void> {
    const names = failed.slice(0, 10).map((r) => `\`${neutralizeLog(r.name).replace(/[`\r\n]/g, " ").slice(0, 100)}\``).join(", ");
    const text = `CI ist nach ${attempts} Reparaturen weiter rot, bitte ansehen. (Commit ${headSha.slice(0, 12)}; fehlgeschlagen: ${names})`;
    try {
      await scm.comment(project.repoUrl, pr.number, withMarker(text, "ci-failed", task.id));
    } catch (error) {
      // Der Kommentar ist nicht angekommen: Merker zurücknehmen, die nächste Abfrage versucht es erneut.
      await this.mutate((s) => {
        delete this.taskOf(s, task.id).handledCommits[headSha];
      }).catch(() => undefined);
      throw error;
    }
    const externalId = task.source.kind === "tracker" ? task.source.externalId : undefined;
    const tracker = project.trackerPlugin ? this.deps.trackers.get(project.trackerPlugin) : undefined;
    if (!tracker || externalId === undefined) return;
    try {
      await tracker.comment(externalId, withMarker(text, "ci-failed", task.id));
    } catch (error) {
      this.deps.log.warn("Kommentar im Ticket zur roten CI konnte nicht geschrieben werden", { taskId: task.id, message: message(error) });
    }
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

  // ---- Datei ------------------------------------------------------------------

  private taskOf(state: State, taskId: Id): TaskState {
    return (state.tasks[taskId] ??= { handledCommits: {}, fixAttempts: 0, fixRuns: 0, conflictHeads: {} });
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
