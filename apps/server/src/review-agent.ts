import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { InvalidTransitionError } from "@quine/core";
import type { ChoiceSettingDef, SettingsService } from "./settings.js";
import { REGISTRY } from "./settings.js";
import type { Id, Logger, Project, Task } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import { latestPullRequest, type ScmRegistry } from "./pull-requests.js";
import type { TaskService } from "./task-service.js";
import { neutralize, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Review-Agent (Entscheidung 0022, Baustein C): Ein Job der Phase `review` prüft den Branch einer Aufgabe in `in-review` nur lesend.
 *
 * Der Server hält je Aufgabe fest (`<dataDir>/review-agent.json`, atomar geschrieben):
 *  - `pending`: der Commit, der noch geprüft werden soll (gesetzt nach dem Öffnen des PR bzw. nach jedem neuen Push);
 *  - `reviewed`: Commits, für die ein Review-Job vergeben wurde (je Commit höchstens ein Review);
 *  - `gated`: Commits, für die schon ein Änderungswunsch des Review-Agenten ausgelöst wurde (`review.agent` = `gate`);
 *  - `gateRequests`: Zähler der Änderungswünsche des Review-Agenten ohne menschliches Zutun. Höchstens einer; nur ein Mensch
 *    (Web-UI oder PR-Review) setzt ihn zurück (`resetGate`), der Review-Agent nie.
 * und je Lauf das Ergebnis (Befunde oder Hinweis), weil das SDK am Lauf kein Feld dafür hat.
 *
 * Reihenfolge gegen Doppeltes: Erst der Merker, dann die Aktion (Kommentar, Änderungswunsch). Stürzt der Server dazwischen ab,
 * fehlt höchstens ein Kommentar bzw. Änderungswunsch; nie entsteht einer doppelt. Eine kaputte Datei gilt als „nichts gemerkt“
 * (mit Warnung). Nur der Server schreibt sie.
 */

/** Grenzen der Ergebnisse (der Worker kürzt entsprechend, der Server lehnt Größeres ab) */
export const MAX_FINDINGS = 50;
export const MAX_FILE = 300;
export const MAX_REASON = 2000;
export const MAX_NOTICE = 500;
const MAX_COMMENT_FINDINGS = 30;

export const findingSchema = z
  .object({
    severity: z.enum(["important", "minor"]),
    file: z.string().max(MAX_FILE),
    line: z.number().int().min(1).max(10_000_000).optional(),
    reason: z.string().max(MAX_REASON),
  })
  .strict();
export type Finding = z.infer<typeof findingSchema>;

/** `review` im Ergebnis eines review-Jobs: Befunde, oder ein Hinweis, wenn die Datei des Agenten fehlte oder ungültig war */
export const reviewResultSchema = z
  .object({
    findings: z.array(findingSchema).max(MAX_FINDINGS).optional(),
    notice: z.string().max(MAX_NOTICE).optional(),
  })
  .strict();
export type ReviewResult = z.infer<typeof reviewResultSchema>;

const storedResultSchema = z.object({
  taskId: z.string(),
  commit: z.string(),
  at: z.string(),
  findings: z.array(findingSchema).default([]),
  notice: z.string().optional(),
});
export type StoredReview = z.infer<typeof storedResultSchema>;

const taskStateSchema = z.object({
  pending: z.string().optional(),
  reviewed: z.array(z.string()).default([]),
  gated: z.array(z.string()).default([]),
  gateRequests: z.number().int().min(0).default(0),
});
export type ReviewTaskState = z.infer<typeof taskStateSchema>;
/** Zustand einer Aufgabe im Export (Entscheidung 0024): der Zustand je Aufgabe plus die Ergebnisse ihrer Läufe (je Lauf-ID). */
export const exportedReviewAgentSchema = taskStateSchema.extend({ results: z.record(storedResultSchema).default({}) });
export type ExportedReviewAgent = z.infer<typeof exportedReviewAgentSchema>;
const stateSchema = z.object({
  tasks: z.record(taskStateSchema).default({}),
  results: z.record(storedResultSchema).default({}),
});
type State = z.infer<typeof stateSchema>;

export type ReviewMode = "off" | "advise" | "gate";

const MODE_DEF = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.agent" && e.type === "choice");

export interface ReviewAgentDeps {
  uow: UnitOfWork;
  settings: Pick<SettingsService, "resolve">;
  scm: ScmRegistry;
  dataDir: string;
  now: () => Date;
  log: Logger;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

/** Aus Text des Agenten (fremd) einen Namen für eine Zeile machen: keine Backticks, keine Zeilenumbrüche, entschärft. */
const plain = (text: string, max: number): string => neutralize(text.replace(/[`\r\n]+/g, " ").trim()).slice(0, max);

const where = (f: Finding): string => (f.file === "" ? "" : `${plain(f.file, MAX_FILE)}${f.line === undefined ? "" : `:${f.line}`}: `);

/** Eine Zeile je Befund: `- [wichtig] Datei:Zeile: Begründung` (Begründung entschärft, ohne Zeilenumbruch). */
export function findingLine(f: Finding): string {
  return `- [${f.severity === "important" ? "wichtig" : "gering"}] ${where(f)}${plain(f.reason, MAX_REASON)}`;
}

/** Text des PR-Kommentars (ohne Markierung). Alles Fremde ist entschärft. Reine Funktion. */
export function commentText(commit: string, result: ReviewResult): string {
  const head = `Review des Agenten (Commit ${commit.slice(0, 12)})`;
  const findings = result.findings ?? [];
  if (result.notice !== undefined && findings.length === 0) return `${head}: ${plain(result.notice, MAX_NOTICE)}`;
  if (findings.length === 0) return `${head}: keine Befunde.`;
  const important = findings.filter((f) => f.severity === "important").length;
  const shown = [...findings].sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important")).slice(0, MAX_COMMENT_FINDINGS);
  const lines = shown.map(findingLine);
  if (findings.length > shown.length) lines.push(`- … und ${findings.length - shown.length} weitere`);
  return `${head}: ${findings.length} ${findings.length === 1 ? "Befund" : "Befunde"}, davon ${important} wichtig.\n\n${lines.join("\n")}`;
}

/** Text des Änderungswunsches bei `gate`: nur die wichtigen Befunde. */
export function gateText(commit: string, findings: readonly Finding[]): string {
  const important = findings.filter((f) => f.severity === "important");
  const shown = important.slice(0, MAX_COMMENT_FINDINGS);
  const lines = shown.map(findingLine);
  if (important.length > shown.length) lines.push(`- … und ${important.length - shown.length} weitere`);
  return `Änderungswunsch des Review-Agenten (Commit ${commit.slice(0, 12)}): ${important.length} wichtige ${important.length === 1 ? "Befund" : "Befunde"}\n\n${lines.join("\n")}`;
}

export class ReviewAgent {
  private tasks: Pick<TaskService, "requestChanges"> | undefined;
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibvorgänge nacheinander */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: ReviewAgentDeps) {
    this.file = join(deps.dataDir, "review-agent.json");
  }

  /** `TaskService` entsteht nach diesem Dienst und wird nachgereicht. */
  setTasks(tasks: Pick<TaskService, "requestChanges">): void {
    this.tasks = tasks;
  }

  /** Nur lesend (Export, Entscheidung 0024): Zustand und Lauf-Ergebnisse der gegebenen Aufgaben aus `review-agent.json`; kaputte Datei = leer. */
  async exportState(taskIds: readonly Id[]): Promise<Record<Id, ExportedReviewAgent>> {
    await this.chain;
    const state = await this.load();
    const byTask = new Map<Id, Record<Id, StoredReview>>();
    for (const [runId, result] of Object.entries(state.results)) {
      const own = byTask.get(result.taskId) ?? {};
      own[runId] = result;
      byTask.set(result.taskId, own);
    }
    const out: Record<Id, ExportedReviewAgent> = {};
    for (const id of taskIds) {
      const own = state.tasks[id];
      const results = byTask.get(id);
      if (own === undefined && results === undefined) continue;
      out[id] = structuredClone({ ...(own ?? { reviewed: [], gated: [], gateRequests: 0 }), results: results ?? {} });
    }
    return out;
  }

  /** Schreibend (Import, Entscheidung 0024): ergänzt Zustand und Ergebnisse neu übernommener Aufgaben; Vorhandenes bleibt. Über die Schreibkette, atomar. */
  async importState(entries: Record<Id, ExportedReviewAgent>): Promise<void> {
    if (Object.keys(entries).length === 0) return;
    await this.mutate((s) => {
      for (const [taskId, entry] of Object.entries(entries)) {
        const { results, ...own } = structuredClone(entry);
        s.tasks[taskId] ??= own;
        for (const [runId, result] of Object.entries(results)) s.results[runId] ??= result;
      }
    });
  }

  /** Wirksames `review.agent` des Projekts. */
  mode(projectId: Id): ReviewMode {
    const value = MODE_DEF ? this.deps.settings.resolve(MODE_DEF, projectId).value : "off";
    return value === "advise" || value === "gate" ? value : "off";
  }

  /** Ist der Review-Agent für das Projekt an? (Für den Scheduler.) */
  enabled(projectId: Id): boolean {
    return this.mode(projectId) !== "off";
  }

  /** Basis-Branch des Projekts (`defaultBase` des SCM-Plugins) für den Diff des Reviews. */
  baseOf(project: Pick<Project, "scmPlugin">): string {
    return this.deps.scm.get(project.scmPlugin)?.defaultBase ?? "main";
  }

  // ---- Auftrag ---------------------------------------------------------------

  /** Nach einem Push mit geöffnetem PR: Der Commit soll geprüft werden (nur bei `review.agent` ≠ `off`). */
  async notePush(taskId: Id, commit: string): Promise<void> {
    const task = await this.deps.uow.read.tasks.get(taskId);
    if (!task || !this.enabled(task.projectId)) return;
    const own = (await this.load()).tasks[taskId];
    if (own?.pending === commit || own?.reviewed.includes(commit)) return;
    await this.mutate((s) => {
      this.taskOf(s, taskId).pending = commit;
    });
  }

  /** Der Commit, der für die Aufgabe noch geprüft werden soll (für den Scheduler). */
  async pendingCommit(taskId: Id): Promise<string | undefined> {
    return (await this.load()).tasks[taskId]?.pending;
  }

  /** Ein Review-Job für den Commit ist vergeben: nicht noch einmal einstellen (auch nicht nach einem Fehlschlag des Jobs). */
  async begin(taskId: Id, commit: string): Promise<void> {
    const own = (await this.load()).tasks[taskId];
    if (own === undefined || (own.pending !== commit && own.reviewed.includes(commit))) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, taskId);
      if (t.pending === commit) delete t.pending;
      if (!t.reviewed.includes(commit)) t.reviewed.push(commit);
    });
  }

  // ---- Ergebnis --------------------------------------------------------------

  /** Das gemerkte Ergebnis eines Review-Laufs, oder `undefined`. */
  async resultOf(runId: Id): Promise<StoredReview | undefined> {
    const stored = (await this.load()).results[runId];
    return stored === undefined ? undefined : structuredClone(stored);
  }

  /**
   * Nimmt das Ergebnis eines abgeschlossenen Review-Laufs an: merken, als PR-Kommentar schreiben, bei `gate` ggf. einen
   * Änderungswunsch auslösen. Fehler beim Kommentieren und beim Änderungswunsch werden nur gewarnt (Zusatz, nie ein Absturz).
   */
  async complete(input: { runId: Id; taskId: Id; commit: string; result: ReviewResult }): Promise<void> {
    const { runId, taskId, commit } = input;
    const result: ReviewResult = input.result;
    await this.mutate((s) => {
      s.results[runId] = { taskId, commit, at: this.deps.now().toISOString(), findings: result.findings ?? [], ...(result.notice === undefined ? {} : { notice: result.notice }) };
    });
    const task = await this.deps.uow.read.tasks.get(taskId);
    const project = task ? await this.deps.uow.read.projects.get(task.projectId) : undefined;
    if (!task || !project) return;
    await this.comment(task, project, commit, result);
    if (this.mode(project.id) === "gate") await this.gate(task, commit, result.findings ?? []);
  }

  private async comment(task: Task, project: Project, commit: string, result: ReviewResult): Promise<void> {
    try {
      const entry = this.deps.scm.get(project.scmPlugin);
      const pr = latestPullRequest(await this.deps.uow.read.runs.list({ taskId: task.id }));
      if (!entry || !pr) return;
      await entry.scm.comment(project.repoUrl, pr.number, withMarker(commentText(commit, result), "review", task.id));
    } catch (error) {
      this.deps.log.warn("Kommentar des Review-Agenten am Pull Request fehlgeschlagen", { taskId: task.id, message: message(error) });
    }
  }

  /**
   * `gate`: Mindestens ein wichtiger Befund wirkt wie ein Änderungswunsch, einmal je Commit und höchstens einmal je Aufgabe ohne
   * menschliches Zutun (`gateRequests`). Erst der Merker, dann die Aktion. 409 (nicht mehr `in-review`): Der Merker bleibt;
   * jeder andere Fehler nimmt ihn zurück.
   */
  private async gate(task: Task, commit: string, findings: readonly Finding[]): Promise<void> {
    if (!this.tasks || !findings.some((f) => f.severity === "important")) return;
    const own = (await this.load()).tasks[task.id];
    if ((own?.gateRequests ?? 0) >= 1 || own?.gated.includes(commit)) return;
    await this.mutate((s) => {
      const t = this.taskOf(s, task.id);
      t.gated.push(commit);
      t.gateRequests += 1;
    });
    try {
      await this.tasks.requestChanges(task.id, gateText(commit, findings), "review-agent");
    } catch (error) {
      // Nicht mehr in-review (HTTP 409: unerlaubter Übergang): Der Merker bleibt, es ist nichts zu tun.
      if (error instanceof InvalidTransitionError || (error instanceof ApiError && error.status === 409)) return;
      await this.mutate((s) => {
        const t = this.taskOf(s, task.id);
        t.gated = t.gated.filter((c) => c !== commit);
        t.gateRequests = Math.max(0, t.gateRequests - 1);
      }).catch(() => undefined);
      this.deps.log.warn("Änderungswunsch des Review-Agenten konnte nicht angelegt werden", { taskId: task.id, message: message(error) });
      return;
    }
    this.deps.log.info("Review-Agent verlangt Änderungen", { taskId: task.id, commit: commit.slice(0, 12) });
  }

  /** Ein Mensch hat Änderungen verlangt (Web-UI, PR-Review): Der Review-Agent darf wieder einmal Änderungen verlangen. */
  async resetGate(taskId: Id): Promise<void> {
    if (((await this.load()).tasks[taskId]?.gateRequests ?? 0) === 0) return;
    await this.mutate((s) => {
      this.taskOf(s, taskId).gateRequests = 0;
    });
  }

  // ---- Datei -----------------------------------------------------------------

  private taskOf(state: State, taskId: Id): ReviewTaskState {
    return (state.tasks[taskId] ??= { reviewed: [], gated: [], gateRequests: 0 });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("review-agent.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {}, results: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("review-agent.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {}, results: {} };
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
