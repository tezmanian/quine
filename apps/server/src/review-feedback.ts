import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, ReviewFeedback, ScmProvider, Task } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import type { TrackerRegistry } from "./intake.js";
import type { PullRequestRef, ScmEntry } from "./pull-requests.js";
import type { TaskService } from "./task-service.js";
import { neutralize } from "./ticket-comment.js";
import { hasQuineMarker, mayDecide, parseApprovers } from "./ticket-decision.js";
import type { UnitOfWork } from "./unit.js";

/**
 * Änderungswünsche aus dem PR-Review übernehmen (Entscheidung 0022, Baustein B).
 *
 * `evaluate` läuft bei jeder Abfrage eines offenen PR von Quine (siehe `PullRequests`), nur wenn das SCM-Plugin
 * `listReviewFeedback` hat und die Aufgabe `in-review` ist. Ein Review „Changes requested“ von jemandem, der freigeben darf
 * (`approvers` des Tracker-Plugins; leer = jeder, den das SCM-Plugin durchlässt), löst einmal `requestChanges` aus, mit dem
 * Review-Text und den Zeilen-Kommentaren (Datei:Zeile). Fremder Text wird entschärft und auf `MAX_REVIEW_TEXT` Zeichen begrenzt.
 * Beiträge mit Quine-Markierung zählen nie. Projekte ohne Tracker-Plugin lösen nichts aus.
 *
 * Reihenfolge gegen Doppeltes: Erst der Merker der Review-ID in `<dataDir>/reviews.json` (atomar), dann `requestChanges`.
 * Ist die Aufgabe inzwischen nicht mehr `in-review` (409), bleibt der Merker; scheitert die Aktion anders, wird er zurückgenommen.
 * Eine kaputte Datei gilt als „nichts gemerkt“ (mit Warnung). Nur der Server schreibt sie.
 */

/** Höchstlänge des Änderungswunsches aus einem Review (Zeichen, inklusive Hinweis „[gekürzt]“). */
export const MAX_REVIEW_TEXT = 20_000;
export const TRUNCATED_NOTE = "[gekürzt]";

export const taskSchema = z.object({ handled: z.record(z.string()).default({}) });
const stateSchema = z.object({ tasks: z.record(taskSchema).default({}) });
type State = z.infer<typeof stateSchema>;
export type ReviewTaskState = z.infer<typeof taskSchema>;

export interface ReviewFeedbackDeps {
  uow: UnitOfWork;
  trackers: TrackerRegistry;
  dataDir: string;
  now: () => Date;
  log: Logger;
}

type Listing = ScmProvider & Required<Pick<ScmProvider, "listReviewFeedback">>;
const canList = (scm: ScmProvider): scm is Listing => typeof scm.listReviewFeedback === "function";

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

/** Kürzt auf höchstens `max` Zeichen (inklusive Hinweis), ohne ein Surrogat-Paar zu zerreißen. */
export function limitText(text: string, max: number = MAX_REVIEW_TEXT): string {
  if (text.length <= max) return text;
  const note = `\n${TRUNCATED_NOTE}`;
  let cut = text.slice(0, Math.max(0, max - note.length));
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}${note}`;
}

/** Aus fremdem Text einen Namen für eine Zeile machen: keine Backticks, keine Zeilenumbrüche, entschärft. */
const plainName = (text: string): string => neutralize(text.replace(/[`\r\n]+/g, " ").trim());

/** Eine Zeile je Zeilen-Kommentar; weitere Zeilen des Kommentars werden eingerückt. */
function commentLine(c: ReviewFeedback): string {
  const place = c.path === undefined || c.path === "" ? "" : `${plainName(c.path)}${c.line === undefined ? "" : `:${c.line}`}`;
  const text = neutralize(c.body.trim()).replace(/\r?\n/g, "\n  ");
  return `- ${place === "" ? "" : `${place}: `}${text}`;
}

/**
 * Text des Änderungswunsches: Kopf, Review-Text, je Zeilen-Kommentar eine Zeile `- Datei:Zeile: Text`. Reine Funktion.
 * `comments`: nur die Zeilen-Kommentare dieses Reviews. Kommentare mit Quine-Markierung oder leerem Text entfallen.
 */
export function buildReviewText(review: ReviewFeedback, comments: readonly ReviewFeedback[]): string {
  const parts = [`Änderungswunsch aus dem PR-Review von ${plainName(review.author)} (Review ${plainName(review.id)})`];
  const body = review.body.trim();
  if (body !== "") parts.push(neutralize(body));
  const lines = comments.filter((c) => c.body.trim() !== "" && !hasQuineMarker(c.body)).map(commentLine);
  if (lines.length > 0) parts.push(lines.join("\n"));
  return limitText(parts.join("\n\n"));
}

const reviewOf = (c: ReviewFeedback): string => c.id.split(":", 1)[0] ?? "";

export class ReviewFeedbackIntake {
  private tasks: Pick<TaskService, "requestChanges"> | undefined;
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  /** Schreibvorgänge nacheinander */
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly noted = new Set<string>();

  constructor(private readonly deps: ReviewFeedbackDeps) {
    this.file = join(deps.dataDir, "reviews.json");
  }

  /** Nur lesend (Export, Entscheidung 0024): der aktuelle Zustand der gegebenen Aufgaben aus `reviews.json`; kaputte Datei = leer. */
  async exportState(taskIds: readonly Id[]): Promise<Record<Id, ReviewTaskState>> {
    await this.chain;
    const state = await this.load();
    const out: Record<Id, ReviewTaskState> = {};
    for (const id of taskIds) if (state.tasks[id] !== undefined) out[id] = structuredClone(state.tasks[id]);
    return out;
  }

  /** Schreibend (Import, Entscheidung 0024): ergänzt den Zustand neu übernommener Aufgaben; Vorhandenes bleibt. Über die Schreibkette, atomar. */
  async importState(entries: Record<Id, ReviewTaskState>): Promise<void> {
    if (Object.keys(entries).length === 0) return;
    await this.mutate((s) => {
      for (const [id, entry] of Object.entries(entries)) s.tasks[id] ??= structuredClone(entry);
    });
  }

  /** `TaskService` entsteht nach `PullRequests` und wird nachgereicht. */
  setTasks(tasks: Pick<TaskService, "requestChanges">): void {
    this.tasks = tasks;
  }

  private noteOnce(key: string): boolean {
    if (this.noted.has(key)) return false;
    this.noted.add(key);
    return true;
  }

  /** Wertet die Reviews eines offenen PR aus. Fehler des SCM werfen (der Aufrufer warnt, die nächste Abfrage versucht es erneut). */
  async evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef): Promise<void> {
    const scm = entry.scm;
    if (!canList(scm)) return; // wie bisher
    if (task.status !== "in-review" || !this.tasks) return;

    // Ohne Tracker-Plugin gibt es keine `approvers`: nichts auslösen.
    const trackerName = project.trackerPlugin;
    const config = trackerName ? this.deps.trackers.configOf(trackerName) : undefined;
    if (!trackerName || !config) {
      if (this.noteOnce(`no-tracker:${project.id}`)) {
        this.deps.log.info("Projekt ohne geladenes Tracker-Plugin: Änderungswünsche aus PR-Reviews werden nicht übernommen (approvers fehlt)", { projectId: project.id });
      }
      return;
    }
    const approvers = parseApprovers(config["approvers"]);
    if (approvers === undefined && this.noteOnce(`approvers-invalid:${trackerName}`)) {
      this.deps.log.warn(`Konfiguration approvers von ${trackerName} ist ungültig (erwartet: Liste von Logins): niemand darf per PR-Review Änderungen anfordern`);
    }

    const state = await this.load();
    const handled = state.tasks[task.id]?.handled ?? {};
    const floor = await this.floorOf(task);
    const remembered = Object.values(handled).map((t) => Date.parse(t)).filter((t) => !Number.isNaN(t));
    const sinceMs = Math.max(floor ?? Number.NEGATIVE_INFINITY, ...remembered);
    const items = await scm.listReviewFeedback(project.repoUrl, pr.number, Number.isFinite(sinceMs) ? { since: new Date(sinceMs).toISOString() } : undefined);

    const wishes = items
      .filter((i) => i.kind === "review" && i.state === "changes_requested" && handled[i.id] === undefined && !hasQuineMarker(i.body))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const review of wishes) {
      // Auch ohne `since` im Plugin: Was vor dem jüngsten Lauf liegt, gilt als erledigt.
      if (floor !== undefined && Date.parse(review.createdAt) < floor) continue;
      if (!mayDecide(approvers, review.author)) {
        await this.remember(task.id, review);
        if (this.noteOnce(`denied:${task.id}:${review.id}`)) {
          this.deps.log.info("Review mit Änderungswünschen von jemandem ohne Berechtigung (approvers) wird nicht übernommen", { taskId: task.id, review: review.id, author: plainName(review.author) });
        }
        continue;
      }
      const comments = items.filter((i) => i.kind === "comment" && reviewOf(i) === review.id);
      await this.request(task, review, buildReviewText(review, comments));
      return; // nach dem Übergang ist die Aufgabe nicht mehr in-review; höchstens ein Review je Abfrage
    }
  }

  private async request(task: Task, review: ReviewFeedback, text: string): Promise<void> {
    await this.remember(task.id, review);
    try {
      await this.tasks?.requestChanges(task.id, text, "review");
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) return; // nicht mehr in-review: Merker bleibt
      await this.forget(task.id, review.id).catch(() => undefined);
      throw error;
    }
    this.deps.log.info("Änderungswunsch aus dem PR-Review übernommen", { taskId: task.id, review: review.id });
  }

  /**
   * Start des jüngsten Laufs mit PR; davor liegende Reviews gelten als behandelt. Bewusst der Start, nicht das Ende: Ein Review,
   * das während eines Laufs (z. B. einer CI-Reparatur) abgegeben wird, gilt dem neuen Stand und darf nicht verloren gehen.
   */
  private async floorOf(task: Task): Promise<number | undefined> {
    const runs = (await this.deps.uow.read.runs.list({ taskId: task.id })).filter((r) => r.pullRequest !== undefined);
    runs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const at = runs.at(-1)?.startedAt ?? runs.at(-1)?.finishedAt;
    const ms = at === undefined ? Number.NaN : Date.parse(at);
    return Number.isNaN(ms) ? undefined : ms;
  }

  // ---- Datei ------------------------------------------------------------------

  private remember(taskId: string, review: ReviewFeedback): Promise<void> {
    return this.mutate((s) => {
      (s.tasks[taskId] ??= { handled: {} }).handled[review.id] = review.createdAt;
    });
  }

  private forget(taskId: string, reviewId: string): Promise<void> {
    return this.mutate((s) => {
      delete s.tasks[taskId]?.handled[reviewId];
    });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("reviews.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: message(error) });
      return { tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("reviews.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: message(error) });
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
