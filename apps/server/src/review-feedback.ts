import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, ReviewFeedback, ScmProvider, Task } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";
import type { CiRepair, ConflictFix, FeedbackFix } from "./ci-repair.js";
import type { TrackerRegistry } from "./intake.js";
import type { PullRequestRef, ScmEntry } from "./pull-requests.js";
import { MAX_PENDING, MAX_REVIEW_TEXT, TRUNCATED_NOTE, buildOrdersText, buildRefs, isConflictOrder, limitText, orderFromComment, plainName, type Order } from "./quine-commands.js";
import { REGISTRY, type ChoiceSettingDef, type SettingsService } from "./settings.js";
import type { TaskService } from "./task-service.js";
import { neutralize } from "./ticket-comment.js";
import { hasQuineMarker, mayDecide, parseApprovers } from "./ticket-decision.js";
import type { UnitOfWork } from "./unit.js";

export { MAX_REVIEW_TEXT, TRUNCATED_NOTE, limitText };

/**
 * Änderungswünsche aus dem PR-Review übernehmen (Entscheidung 0022, Baustein B).
 *
 * `evaluate` läuft bei jeder Abfrage eines offenen PR von Quine (siehe `PullRequests`), nur wenn das SCM-Plugin
 * `listReviewFeedback` hat und die Aufgabe `in-review` ist. Ein Review „Changes requested“ von jemandem, der freigeben darf
 * (`approvers` des Tracker-Plugins; leer = jeder, den das SCM-Plugin durchlässt), löst einmal `requestChanges` aus, mit dem
 * Review-Text und den Zeilen-Kommentaren (Datei:Zeile). Fremder Text wird entschärft und auf `MAX_REVIEW_TEXT` Zeichen begrenzt.
 * Beiträge mit Quine-Markierung zählen nie. Projekte ohne Tracker-Plugin lösen nichts aus.
 *
 * Aufträge per `/quine`-Kommentar (Entscheidung 0027, Baustein B): Kommentare der Unterhaltung des PR (`kind: "comment"`, id `issue:<id>`),
 * die mit `/quine` beginnen, von Berechtigten (gleiche Regeln; Quine-Markierung zählt nie) werden gemerkt (`pending` in `reviews.json`,
 * schon entschärft) und in `in-review` zu **einem** Nachbesserungs-Job `fix.kind = "feedback"` gebündelt. Das Sammeln läuft auch in
 * `queued`/`running`; ausgeführt wird erst in `in-review`. Ein Auftrag zum Konflikt bei nicht mergebarem PR wird allein als
 * `kind: "conflict"` ausgeführt (auch bei `conflicts.autoResolve = false`). Ein Auftrag setzt `fixRuns` zurück und ignoriert `fix.maxRuns`.
 * Mit `review.changes = fix` wirkt auch ein Review „Changes requested“ wie ein Auftrag.
 *
 * Reihenfolge gegen Doppeltes: Erst der Merker der Review-ID in `<dataDir>/reviews.json` (atomar), dann `requestChanges`.
 * Ist die Aufgabe inzwischen nicht mehr `in-review` (409), bleibt der Merker; scheitert die Aktion anders, wird er zurückgenommen.
 * Eine kaputte Datei gilt als „nichts gemerkt“ (mit Warnung). Nur der Server schreibt sie.
 */

const orderSchema = z.object({ id: z.string(), author: z.string(), text: z.string(), createdAt: z.string() });
export const taskSchema = z.object({
  handled: z.record(z.string()).default({}),
  /** Gesammelte, noch nicht ausgeführte Aufträge (schon entschärft); fehlt in älteren Dateien */
  pending: z.array(orderSchema).default([]),
});
const stateSchema = z.object({ tasks: z.record(taskSchema).default({}) });
type State = z.infer<typeof stateSchema>;
export type ReviewTaskState = z.infer<typeof taskSchema>;

export interface ReviewFeedbackDeps {
  uow: UnitOfWork;
  trackers: TrackerRegistry;
  dataDir: string;
  now: () => Date;
  log: Logger;
  /** Merker und Einstellen der Nachbesserung (`ci.json`, Besitzer `CiRepair`) */
  ci: Pick<CiRepair, "taskState" | "updateTask" | "queueFix">;
  settings: Pick<SettingsService, "resolve">;
}

const CHANGES = REGISTRY.find((e): e is ChoiceSettingDef => e.key === "review.changes" && e.type === "choice");

type Listing = ScmProvider & Required<Pick<ScmProvider, "listReviewFeedback">>;
const canList = (scm: ScmProvider): scm is Listing => typeof scm.listReviewFeedback === "function";

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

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
/** Präfix der id eines Kommentars der Unterhaltung des PR (kein Review): `issue:<id>` */
const CONVERSATION = "issue";

export class ReviewFeedbackIntake {
  private tasks: Pick<TaskService, "requestChanges"> | undefined;
  private onOrder: ((taskId: string) => Promise<void>) | undefined;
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

  /** Anzahl der gemerkten, noch nicht ausgeführten /quine-Aufträge der Aufgabe (für den Auto-Merge, Entscheidung 0030). */
  async pendingOrders(taskId: Id): Promise<number> {
    return (await this.load()).tasks[taskId]?.pending.length ?? 0;
  }

  /** `TaskService` entsteht nach `PullRequests` und wird nachgereicht. */
  setTasks(tasks: Pick<TaskService, "requestChanges">): void {
    this.tasks = tasks;
  }

  /** Der Review-Agent (Zähler der Nachbesserungsrunden, Entscheidung 0027 C) entsteht nach diesem Objekt; ein /quine-Auftrag setzt ihn zurück. */
  setOnOrder(fn: ((taskId: string) => Promise<void>) | undefined): void {
    this.onOrder = fn;
  }

  private noteOnce(key: string): boolean {
    if (this.noted.has(key)) return false;
    this.noted.add(key);
    return true;
  }

  /**
   * Wertet Reviews und Kommentare eines offenen PR aus. In `queued`/`running` wird nur gesammelt, in `in-review` auch ausgelöst.
   * `mergeable` kommt aus `getPullRequest` (`undefined`: unbekannt). Fehler des SCM werfen (der Aufrufer warnt, die nächste Abfrage versucht es erneut).
   */
  async evaluate(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable?: boolean): Promise<void> {
    const scm = entry.scm;
    if (!canList(scm)) return; // wie bisher
    if (!this.tasks) return;
    const inReview = task.status === "in-review";
    if (!inReview && task.status !== "queued" && task.status !== "running") return;

    // Ohne Tracker-Plugin gibt es keine `approvers`: nichts auslösen.
    const trackerName = project.trackerPlugin;
    const config = trackerName ? this.deps.trackers.configOf(trackerName) : undefined;
    if (!trackerName || !config) {
      if (this.noteOnce(`no-tracker:${project.id}`)) {
        this.deps.log.info("Projekt ohne geladenes Tracker-Plugin: Änderungswünsche und /quine-Aufträge aus dem Pull Request werden nicht übernommen (approvers fehlt)", { projectId: project.id });
      }
      return;
    }
    const approvers = parseApprovers(config["approvers"]);
    if (approvers === undefined && this.noteOnce(`approvers-invalid:${trackerName}`)) {
      this.deps.log.warn(`Konfiguration approvers von ${trackerName} ist ungültig (erwartet: Liste von Logins): niemand darf per Pull Request Änderungen anfordern`);
    }

    const state = await this.load();
    const handled = state.tasks[task.id]?.handled ?? {};
    const floor = await this.floorOf(task);
    const remembered = Object.values(handled).map((t) => Date.parse(t)).filter((t) => !Number.isNaN(t));
    const sinceMs = Math.max(floor ?? Number.NEGATIVE_INFINITY, ...remembered);
    const items = await scm.listReviewFeedback(project.repoUrl, pr.number, Number.isFinite(sinceMs) ? { since: new Date(sinceMs).toISOString() } : undefined);
    const asFix = (CHANGES ? this.deps.settings.resolve(CHANGES, project.id).value : "replan") === "fix";

    const fresh = items
      .filter((i) => handled[i.id] === undefined && !hasQuineMarker(i.body))
      .filter((i) => floor === undefined || !(Date.parse(i.createdAt) < floor)) // auch ohne `since` im Plugin: Was vor dem jüngsten Lauf liegt, gilt als erledigt
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    const orders: { item: ReviewFeedback; order: Order }[] = [];
    let replan: ReviewFeedback | undefined;
    for (const item of fresh) {
      const isReview = item.kind === "review" && item.state === "changes_requested";
      const isOrder = item.kind === "comment" && reviewOf(item) === CONVERSATION && orderFromComment(item) !== undefined;
      if (!isReview && !isOrder) continue;
      if (!mayDecide(approvers, item.author)) {
        await this.remember(task.id, item);
        if (this.noteOnce(`denied:${task.id}:${item.id}`)) {
          this.deps.log.info("Änderungswunsch oder /quine-Auftrag von jemandem ohne Berechtigung (approvers) wird nicht übernommen", { taskId: task.id, id: item.id, author: plainName(item.author) });
        }
        continue;
      }
      if (isOrder) {
        const order = orderFromComment(item);
        if (order) orders.push({ item, order });
      } else if (asFix) {
        const comments = items.filter((i) => i.kind === "comment" && reviewOf(i) === item.id);
        orders.push({ item, order: { id: item.id, author: item.author, text: buildReviewText(item, comments), createdAt: item.createdAt } });
      } else if (inReview) {
        replan ??= item; // höchstens ein Review je Abfrage
      }
    }
    // Erst der Merker (und die gesammelten Aufträge, in einem Schritt), dann die Aktion.
    if (orders.length > 0) {
      await this.mutate((st) => {
        const t = (st.tasks[task.id] ??= { handled: {}, pending: [] });
        for (const { item, order } of orders) {
          t.handled[item.id] = item.createdAt;
          t.pending.push(order);
        }
        t.pending = t.pending.slice(-MAX_PENDING);
      });
      this.deps.log.info("Aufträge aus dem Pull Request gemerkt", { taskId: task.id, anzahl: orders.length });
    }
    if (replan) {
      const comments = items.filter((i) => i.kind === "comment" && reviewOf(i) === replan.id);
      await this.request(task, replan, buildReviewText(replan, comments));
      return; // nach dem Übergang ist die Aufgabe nicht mehr in-review
    }
    if (inReview) await this.trigger(task, project, entry, pr, mergeable);
  }

  /** In `in-review`: gemerkte Aufträge als **einen** Nachbesserungs-Job einstellen (oder einen beschlossenen Job nachholen). */
  private async trigger(task: Task, project: Project, entry: ScmEntry, pr: PullRequestRef, mergeable: boolean | undefined): Promise<void> {
    const scm = entry.scm;
    const taskState = (await this.load()).tasks[task.id];
    const pending = taskState?.pending ?? [];
    const open = await this.deps.ci.taskState(task.id);
    const stuck = open?.pendingFix;
    // Ein Auftrag war beschlossen, der Rest (Aufräumen, Umstellung nach `queued`) kam nicht an (Absturz dazwischen): nachholen.
    if (stuck?.kind === "feedback" || (stuck?.kind === "conflict" && stuck.orderIds !== undefined)) {
      const done = new Set(stuck.orderIds ?? []);
      await this.dropPending(task.id, done);
      if (stuck.kind === "feedback") await this.deps.ci.queueFix(task.id, stuck);
      return;
    }
    if (pending.length === 0) return;
    if (typeof scm.getChecks !== "function") {
      if (this.noteOnce(`no-checks:${project.id}`)) this.deps.log.warn("Das SCM-Plugin kann den Kopf-Commit nicht nennen (getChecks): /quine-Aufträge werden nicht ausgeführt", { projectId: project.id });
      return;
    }
    const { headSha } = await scm.getChecks(project.repoUrl, pr.number);
    // Ein anderer beschlossener, aber noch nicht eingestellter Job (CI, Konflikt) hat Vorrang, solange sein Kopf-Commit noch stimmt.
    if (stuck && stuck.headSha === headSha) return;

    const conflict = mergeable === false ? pending.find(isConflictOrder) : undefined;
    let fix: ConflictFix | FeedbackFix;
    let used: Order[];
    if (conflict) {
      used = [conflict]; // der Konflikt-Auftrag läuft allein, die übrigen bleiben für den Folgelauf
      fix = { kind: "conflict", attempt: 1, headSha, base: entry.defaultBase, orderIds: [conflict.id] };
    } else {
      used = pending;
      fix = { kind: "feedback", attempt: 1, headSha, text: buildOrdersText(pending), refs: buildRefs(pending), orderIds: pending.map((o) => o.id) };
    }
    const baseSha = headSha;
    // Ein Auftrag setzt den Zähler zurück und prüft `fix.maxRuns` nicht: ein Mensch hat ihn gegeben.
    await this.deps.ci.updateTask(task.id, (t) => {
      t.fixRuns = 0;
      if (fix.kind === "conflict") t.conflictHeads[baseSha] = "requested";
      t.pendingFix = fix;
    });
    await this.onOrder?.(task.id).catch((error: unknown) => this.deps.log.warn("review-agent.json: Zähler konnte nicht zurückgesetzt werden", { taskId: task.id, message: (error instanceof Error ? error.message : String(error)).split("\n")[0] }));
    await this.dropPending(task.id, new Set(used.map((o) => o.id)));
    this.deps.log.info("Aufträge aus dem Pull Request: Nachbesserungs-Job wird eingestellt", { taskId: task.id, art: fix.kind, anzahl: used.length, commit: headSha.slice(0, 12) });
    await this.deps.ci.queueFix(task.id, fix);
  }

  private dropPending(taskId: string, ids: ReadonlySet<string>): Promise<void> {
    return this.mutate((st) => {
      const t = st.tasks[taskId];
      if (t) t.pending = t.pending.filter((o) => !ids.has(o.id));
    });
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
      (s.tasks[taskId] ??= { handled: {}, pending: [] }).handled[review.id] = review.createdAt;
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
