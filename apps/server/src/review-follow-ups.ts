import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { FactoryEvent, Id, Logger, Project, Run, Task } from "@quine/plugin-sdk";
import type { AuditActor, AuditInput } from "./audit-log.js";
import { SYSTEM_AUDIT_ACTOR } from "./audit-log.js";
import { ApiError } from "./errors.js";
import { isSystemTask } from "./learning-system.js";
import { latestPullRequest } from "./pull-requests.js";
import { findingSchema, type Finding, type StoredReview } from "./review-agent.js";
import { MAX_COMMENT, withMarker } from "./ticket-comment.js";
import { auditedTrackerExtensions, hasTrackerMethod, sanitizeLine, sanitizeText, type CapabilityCache } from "./tracker-extensions.js";

/**
 * Offene Review-Befunde als Folge-Ticket (`review.followUps`).
 *
 * Beim Merge (Aufgabe nach `done`, mit Pull Request) sammelt der Server die offenen Befunde des jüngsten Reviews:
 * alle wichtigen und die geringen ohne Einordnung `plan` (`beyond` oder fehlend). Je Aufgabe gibt es höchstens einen Eintrag
 * (`<dataDir>/review-follow-ups.json`, atomar geschrieben) und damit höchstens ein Folge-Ticket, auch nach Neustart oder doppeltem Ereignis.
 *
 *  - `off` (Standard): nichts.
 *  - `suggest`: Entwurf (`draft`) für die Web-UI, Anlegen mit einem Klick; Kommentar „Offene Befunde“ im Ticket.
 *  - `create`: legt das Ticket sofort an, wenn der Tracker `createIssue` kann (sonst wie `suggest`).
 *
 * Das Folge-Ticket trägt nie das Label `quine` (die Ticket-Annahme liest nur dieses), sondern `quine:vorschlag`. Fremdtext (Gründe,
 * Dateinamen, Titel) wird entschärft. Vor dem Anlegen steht der Zustand `creating` in der Datei; bleibt er nach einem Absturz stehen,
 * legt Quine lieber kein zweites Ticket an (ein verwaistes ist möglich).
 */

export const FOLLOW_UP_LABEL = "quine:vorschlag";
export type FollowUpMode = "off" | "suggest" | "create";

const MAX_LISTED = 30;
const MAX_REASON_LINE = 400;
const MAX_FILE_LINE = 200;

/** Befunde, die nach dem Merge offen sind: wichtige und geringe ohne Einordnung `plan`. Ohne Review oder bei ungültigem Review: keine. */
export function openFindings(review: Pick<StoredReview, "findings" | "notice"> | undefined): Finding[] {
  if (review === undefined || review.notice !== undefined) return [];
  return review.findings.filter((f) => f.severity === "important" || f.scope !== "plan");
}

const place = (f: Pick<Finding, "file" | "line">): string => {
  const file = sanitizeLine(f.file, MAX_FILE_LINE).replaceAll("`", "'");
  return `\`${file === "" ? "(ohne Datei)" : file}${f.line === undefined ? "" : `:${f.line}`}\``;
};

/** Eine Zeile je Befund: Datei:Zeile, Schwere, Grund (entschärft, gekürzt). */
export function findingLines(findings: readonly Finding[]): string[] {
  const lines = findings.slice(0, MAX_LISTED).map((f) => `- ${place(f)} (${f.severity === "important" ? "wichtig" : "gering"}): ${sanitizeLine(f.reason, MAX_REASON_LINE)}`);
  if (findings.length > MAX_LISTED) lines.push(`- … und ${findings.length - MAX_LISTED} weitere (siehe Review in der Web-UI)`);
  return lines;
}

export const followUpTitle = (task: Pick<Task, "title">): string => sanitizeLine(`Offene Review-Befunde zu ${sanitizeLine(task.title, 150)}`);

const taskUrl = (webPublicUrl: string, taskId: Id): string => `${webPublicUrl.replace(/\/+$/, "")}/tasks/${taskId}`;

interface TextInput {
  task: Pick<Task, "id" | "title" | "source">;
  findings: readonly Finding[];
  webPublicUrl: string;
  pullRequest?: { number: number; url: string } | undefined;
}

/** Text des Folge-Tickets (nicht markiert; `createIssue` entschärft ihn zusätzlich) */
export function followUpBody(input: TextInput): string {
  const { task, findings, pullRequest } = input;
  const origin = task.source.url !== undefined && /^https?:\/\//.test(task.source.url) ? `Ursprüngliches Ticket: ${sanitizeLine(task.source.url, 300)}` : `Ursprüngliche Aufgabe: ${sanitizeLine(task.title, 150)}`;
  const lines = [
    "Nach dem Merge sind Befunde des Reviews offen geblieben. Dieses Ticket ist ein Vorschlag von Quine; es trägt bewusst nicht das Label `quine`, damit nichts automatisch beginnt.",
    "",
    "## Offene Befunde",
    "",
    ...findingLines(findings),
    "",
    origin,
    ...(pullRequest === undefined ? [] : [`Pull Request: ${sanitizeLine(pullRequest.url, 300)}`]),
    `Review in der Web-UI: ${taskUrl(input.webPublicUrl, task.id)}`,
  ];
  return lines.join("\n");
}

/** Abschnitt „Offene Befunde“ als Kommentar im Original-Ticket (mit Marker) */
export function openFindingsComment(input: TextInput & { mode: "suggest" | "create"; note?: string }): string {
  const { task, findings } = input;
  const how =
    input.mode === "create" && input.note === undefined
      ? "Quine legt dafür ein Folge-Ticket mit dem Label `quine:vorschlag` an (ohne `quine`, es beginnt nichts automatisch)."
      : `Quine schlägt dafür ein Folge-Ticket vor; ein Berechtigter legt es in der Web-UI mit einem Klick an: ${taskUrl(input.webPublicUrl, task.id)}${input.note === undefined ? "" : `\n\n${input.note}`}`;
  const text = [`## Offene Befunde`, "", `Nach dem Merge sind ${findings.length} Befund(e) des Reviews offen:`, "", ...findingLines(findings), "", how].join("\n");
  const safe = sanitizeText(text, MAX_COMMENT - 200);
  return withMarker(safe, "open-findings", task.id);
}

// ---------------------------------------------------------------------------
// Zustand
// ---------------------------------------------------------------------------

const entrySchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  status: z.enum(["draft", "creating", "created", "dismissed"]),
  title: z.string(),
  body: z.string(),
  findings: z.array(findingSchema),
  /** Commit des Reviews, aus dem die Befunde stammen */
  reviewCommit: z.string(),
  createdAt: z.string(),
  pullRequest: z.object({ number: z.number(), url: z.string() }).optional(),
  /** Warum nur ein Vorschlag entstand oder warum das Anlegen scheiterte (kurz, ohne Fremdtext) */
  note: z.string().optional(),
  ticket: z.object({ externalId: z.string(), url: z.string() }).optional(),
  decidedBy: z.string().optional(),
  decidedAt: z.string().optional(),
});
export type FollowUpEntry = z.infer<typeof entrySchema>;
const stateSchema = z.object({ entries: z.record(entrySchema).default({}) });
type State = z.infer<typeof stateSchema>;

export interface ReviewFollowUpsDeps {
  dataDir: string;
  now: () => Date;
  log: Logger;
  webPublicUrl: string;
  getTask: (id: Id) => Promise<Task | undefined>;
  getProject: (id: Id) => Promise<Project | undefined>;
  listRuns: (taskId: Id) => Promise<Run[]>;
  latestReview: (taskId: Id) => Promise<StoredReview | undefined>;
  mode: (projectId: Id) => FollowUpMode;
  postComment: (taskId: Id, key: string, body: string) => Promise<void>;
  /** Tracker-Plugin des Projekts (`TrackerRegistry.get`) */
  tracker: (pluginName: string) => unknown;
  audit: { record(input: AuditInput): Promise<void> };
  cache: CapabilityCache;
  /** Tracker-Projekt (`owner/repo`) aus der Repo-URL */
  trackerProject: (project: Project) => string;
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class ReviewFollowUps {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private creating: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: ReviewFollowUpsDeps) {
    this.file = join(deps.dataDir, "review-follow-ups.json");
  }

  /** Für `bus.onAny`; wirft nie */
  handle(event: FactoryEvent): Promise<void> {
    if (event.type !== "task.status" || event.status !== "done") return Promise.resolve();
    return this.onDone(event.taskId).catch((error: unknown) => this.deps.log.warn("Folge-Ticket für offene Befunde konnte nicht vorbereitet werden", { taskId: event.taskId, message: message(error) }));
  }

  /** Der Eintrag der Aufgabe oder `undefined` */
  async view(taskId: Id): Promise<FollowUpEntry | undefined> {
    const entry = (await this.load()).entries[taskId];
    return entry === undefined ? undefined : structuredClone(entry);
  }

  private async onDone(taskId: Id): Promise<void> {
    const task = await this.deps.getTask(taskId);
    if (!task || isSystemTask(task)) return;
    const mode = this.deps.mode(task.projectId);
    if (mode === "off") return;
    if ((await this.load()).entries[taskId] !== undefined) return;
    const runs = await this.deps.listRuns(taskId);
    const pullRequest = latestPullRequest(runs);
    if (pullRequest === undefined) return;
    const review = await this.deps.latestReview(taskId);
    const findings = openFindings(review);
    if (review === undefined || findings.length === 0) return;
    const input: TextInput = { task, findings, webPublicUrl: this.deps.webPublicUrl, pullRequest };
    const entry: FollowUpEntry = {
      taskId,
      projectId: task.projectId,
      status: "draft",
      title: followUpTitle(task),
      body: followUpBody(input),
      findings,
      reviewCommit: review.commit,
      createdAt: this.deps.now().toISOString(),
      pullRequest,
    };
    let fresh = false;
    await this.mutate((s) => {
      if (s.entries[taskId] === undefined) {
        s.entries[taskId] = entry;
        fresh = true;
      }
    });
    if (!fresh) return;
    let note: string | undefined;
    let created = false;
    if (mode === "create") {
      try {
        await this.create(taskId, SYSTEM_AUDIT_ACTOR);
        created = true;
      } catch (error) {
        note = error instanceof ApiError && error.code === "unsupported" ? "Der Tracker kann keine Tickets anlegen; es bleibt bei einem Vorschlag in der Web-UI." : "Das Folge-Ticket konnte nicht angelegt werden; es bleibt bei einem Vorschlag in der Web-UI.";
        this.deps.log.warn("Folge-Ticket nicht angelegt, der Entwurf bleibt", { taskId, message: message(error) });
      }
    }
    try {
      await this.deps.postComment(taskId, `open-findings:${taskId}`, openFindingsComment({ ...input, mode: created ? "create" : "suggest", ...(note !== undefined ? { note } : {}) }));
    } catch (error) {
      this.deps.log.warn("Kommentar „Offene Befunde“ konnte nicht geschrieben werden", { taskId, message: message(error) });
    }
  }

  /**
   * Legt das Folge-Ticket an (Klick oder `create`). Höchstens einmal je Aufgabe: ein schon angelegter Eintrag wird unverändert zurückgegeben;
   * verworfen oder in Arbeit (`creating`) → 409. Ein Fehler des Trackers lässt den Entwurf anlegbar (`draft`).
   */
  create(taskId: Id, actor: AuditActor): Promise<FollowUpEntry> {
    const run = this.creating.then(() => this.doCreate(taskId, actor));
    this.creating = run.catch(() => undefined);
    return run;
  }

  private async doCreate(taskId: Id, actor: AuditActor): Promise<FollowUpEntry> {
    const entry = (await this.load()).entries[taskId];
    if (entry === undefined) throw new ApiError(404, "not_found", "Für diese Aufgabe gibt es keinen Vorschlag für ein Folge-Ticket");
    if (entry.status === "created") return structuredClone(entry);
    if (entry.status === "dismissed") throw new ApiError(409, "invalid_state", "Der Vorschlag wurde verworfen");
    if (entry.status === "creating") throw new ApiError(409, "invalid_state", "Das Folge-Ticket wird gerade angelegt oder der Vorgang wurde unterbrochen; bitte im Tracker nachsehen");
    const task = await this.deps.getTask(taskId);
    const project = task && (await this.deps.getProject(task.projectId));
    if (!task || !project?.trackerPlugin) throw new ApiError(409, "unsupported", "Das Projekt hat keinen Tracker");
    if (project.intakeLabel === FOLLOW_UP_LABEL) throw new ApiError(409, "unsupported", "Das Label der Ticket-Annahme ist dasselbe wie das des Vorschlags");
    const provider = this.deps.tracker(project.trackerPlugin);
    if (provider === undefined) throw new ApiError(409, "unsupported", "Das Tracker-Plugin ist nicht geladen");
    const tracker = auditedTrackerExtensions(provider, { audit: this.deps.audit, projectId: project.id, actor, pluginId: project.trackerPlugin, cache: this.deps.cache, allowedLabels: [FOLLOW_UP_LABEL] });
    let trackerProject: string;
    try {
      trackerProject = this.deps.trackerProject(project);
    } catch (error) {
      throw new ApiError(409, "unsupported", message(error));
    }
    if (!(await tracker.capabilities(trackerProject)).createIssue) throw new ApiError(409, "unsupported", "Der Tracker bietet das Anlegen von Tickets nicht an");
    let milestone: string | undefined;
    if (task.source.kind === "tracker" && task.source.externalId !== undefined && hasTrackerMethod(provider, "getMilestone")) {
      try {
        milestone = await provider.getMilestone(task.source.externalId);
      } catch (error) {
        this.deps.log.info("Meilenstein des Original-Tickets nicht lesbar, das Folge-Ticket entsteht ohne", { taskId, message: message(error) });
      }
    }
    // Atomar: nur von `draft` auf `creating` (ein zwischenzeitliches Verwerfen oder paralleles Anlegen gewinnt)
    let blocked: ApiError | undefined;
    await this.mutate((s) => {
      const own = s.entries[taskId];
      if (own?.status === "draft") own.status = "creating";
      else if (own?.status === "created") blocked = new ApiError(409, "invalid_state", "Das Folge-Ticket ist schon angelegt");
      else if (own?.status === "dismissed") blocked = new ApiError(409, "invalid_state", "Der Vorschlag wurde verworfen");
      else blocked = new ApiError(409, "invalid_state", "Das Folge-Ticket wird gerade angelegt oder der Vorgang wurde unterbrochen; bitte im Tracker nachsehen");
    });
    if (blocked) throw blocked;
    let outcome;
    try {
      outcome = await tracker.createIssue(trackerProject, { title: entry.title, body: entry.body, labels: [FOLLOW_UP_LABEL], ...(milestone !== undefined ? { milestone } : {}) });
    } catch (error) {
      await this.mutate((s) => {
        const own = s.entries[taskId];
        if (own?.status === "creating") {
          own.status = "draft";
          own.note = "Anlegen im Tracker fehlgeschlagen";
        }
      });
      throw error;
    }
    if (outcome.status === "unsupported") {
      await this.mutate((s) => {
        const own = s.entries[taskId];
        if (own?.status === "creating") own.status = "draft";
      });
      throw new ApiError(409, "unsupported", outcome.reason);
    }
    const ticket = outcome.value;
    await this.mutate((s) => {
      const own = s.entries[taskId];
      if (own) {
        own.status = "created";
        own.ticket = { externalId: ticket.externalId, url: ticket.url };
        own.decidedBy = actor.id;
        own.decidedAt = this.deps.now().toISOString();
        delete own.note;
      }
    });
    return (await this.view(taskId)) as FollowUpEntry;
  }

  /** Verwirft den Entwurf (nur `draft`). Audit-Eintrag schreibt die Route (`follow-up.dismiss`). */
  async dismiss(taskId: Id, actor: AuditActor): Promise<FollowUpEntry> {
    let error: ApiError | undefined;
    await this.mutate((s) => {
      const own = s.entries[taskId];
      if (own === undefined) error = new ApiError(404, "not_found", "Für diese Aufgabe gibt es keinen Vorschlag für ein Folge-Ticket");
      else if (own.status === "dismissed") return;
      else if (own.status !== "draft") error = new ApiError(409, "invalid_state", own.status === "created" ? "Das Folge-Ticket ist schon angelegt" : "Das Folge-Ticket wird gerade angelegt");
      else {
        own.status = "dismissed";
        own.decidedBy = actor.id;
        own.decidedAt = this.deps.now().toISOString();
      }
    });
    if (error) throw error;
    return (await this.view(taskId)) as FollowUpEntry;
  }

  // ---- Datei ---------------------------------------------------------------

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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("review-follow-ups.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: message(error) });
      return { entries: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("review-follow-ups.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: message(error) });
      return { entries: {} };
    }
  }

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
