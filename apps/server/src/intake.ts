import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PluginHost, TypedEventBus } from "@quine/core";
import type { Id, Logger, Project, Task, TaskStatus, TrackerIssue, TrackerProvider } from "@quine/plugin-sdk";
import { splitTitle } from "./app.js";
import type { ServerConfig } from "./config.js";
import { ApiError } from "./errors.js";
import { latestPullRequest, pullRequestTitle } from "./pull-requests.js";
import type { TaskService } from "./task-service.js";
import { planComment, withMarker } from "./ticket-comment.js";
import type { UnitOfWork } from "./unit.js";

/** Höchstlänge des Issue-Textes, der übernommen wird (Issue-Texte sind fremde Eingaben und landen in Prompts). */
export const MAX_ISSUE_BODY = 20_000;
export const TRUNCATED_NOTE = "[gekürzt, vollständiger Text im Issue]";

/** Findet das Tracker-Plugin eines Projekts im Plugin-Host. */
export class TrackerRegistry {
  constructor(private readonly host: PluginHost) {}

  get(name: string): TrackerProvider | undefined {
    const loaded = this.host.get(name);
    if (!loaded || loaded.manifest.extensionPoint !== "tracker") return undefined;
    return loaded.instance as TrackerProvider;
  }

  /** Prüft beim Anlegen oder Ändern eines Projekts: Das Plugin muss geladen sein und ein `tracker`-Plugin sein. */
  check(name: string): void {
    if (!this.get(name)) throw new ApiError(400, "unknown_tracker_plugin", `Tracker-Plugin ${name} ist nicht geladen (oder kein tracker-Plugin)`);
  }
}

/**
 * Leitet das Tracker-Projekt (`owner/name`) aus der Repo-Adresse ab: `https://github.com/owner/name(.git)`.
 * Gilt nur für Hoster mit dieser Form; `Project` hat dafür kein eigenes Feld. Wirft bei allem anderen.
 */
export function trackerProjectFromRepoUrl(repoUrl: string): string {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    throw new Error(`Tracker-Projekt (owner/name) lässt sich nicht aus der Repo-Adresse ableiten: keine gültige URL`);
  }
  const parts = url.pathname.split("/").filter((p) => p !== "");
  const last = parts[1]?.replace(/\.git$/, "");
  if (url.protocol !== "https:" || parts.length !== 2 || !parts[0] || !last) {
    throw new Error("Tracker-Projekt (owner/name) lässt sich nicht aus der Repo-Adresse ableiten (erwartet https://<host>/<owner>/<name>)");
  }
  return `${parts[0]}/${last}`;
}

/** Aufgabe aus einem Issue: erste Zeile des Titels als Titel, Text des Issues (auf 20000 Zeichen begrenzt) als Beschreibung. */
export function taskFromIssue(issue: Pick<TrackerIssue, "title" | "body" | "externalId">): { title: string; body: string } {
  let body = issue.body ?? "";
  if (body.length > MAX_ISSUE_BODY) {
    let cut = body.slice(0, MAX_ISSUE_BODY);
    if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1); // keine halbe Surrogat-Paarung
    body = `${cut}\n\n${TRUNCATED_NOTE}`;
  }
  // Auch der Titel ist begrenzt: nur die ersten 2000 Zeichen kommen in `splitTitle`.
  const split = splitTitle({ title: issue.title.slice(0, 2000), body });
  return { title: split.title === "" ? `Issue ${issue.externalId}` : split.title, body: split.body };
}

// ---- Zustand (intake.json) --------------------------------------------------

type OutboxEntry =
  | { taskId: Id; kind: "status"; value: TaskStatus }
  | { taskId: Id; kind: "link"; value: string; title: string }
  | { taskId: Id; kind: "comment"; value: string };

interface IntakeState {
  version: 1;
  /** Zeitpunkt der letzten vollständig erfolgreichen Abfrage je Projekt */
  since: Record<Id, string>;
  /** Noch nicht angekommene Rückmeldungen */
  outbox: OutboxEntry[];
  /** Schon gemeldete Links und Kommentare (damit nichts doppelt ankommt, auch nach Neustart) */
  reported: string[];
}

const emptyState = (): IntakeState => ({ version: 1, since: {}, outbox: [], reported: [] });

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseState(raw: unknown): IntakeState {
  if (!isObject(raw)) throw new Error("kein Objekt");
  const state = emptyState();
  if (isObject(raw["since"])) {
    for (const [key, value] of Object.entries(raw["since"])) if (typeof value === "string") state.since[key] = value;
  }
  if (Array.isArray(raw["outbox"])) {
    for (const e of raw["outbox"] as unknown[]) {
      if (!isObject(e) || typeof e["taskId"] !== "string" || typeof e["value"] !== "string") continue;
      if (e["kind"] === "status") state.outbox.push({ taskId: e["taskId"], kind: "status", value: e["value"] as TaskStatus });
      else if (e["kind"] === "comment") state.outbox.push({ taskId: e["taskId"], kind: "comment", value: e["value"] });
      else if (e["kind"] === "link" && typeof e["title"] === "string") state.outbox.push({ taskId: e["taskId"], kind: "link", value: e["value"], title: e["title"] });
    }
  }
  if (Array.isArray(raw["reported"])) state.reported = (raw["reported"] as unknown[]).filter((k): k is string => typeof k === "string");
  return state;
}

export interface IntakeDeps {
  uow: UnitOfWork;
  tasks: TaskService;
  trackers: TrackerRegistry;
  bus: TypedEventBus;
  config: Pick<ServerConfig, "intakePollMs" | "webPublicUrl" | "dataDir">;
  log: Logger;
  now: () => Date;
  reportError: (error: unknown, source: string) => void;
}

/**
 * Ticket-Annahme: fragt in Phase 1 ohne Webhooks alle `intakePollMs` die Tracker der Projekte ab, legt je neuem Issue genau
 * eine Aufgabe an und meldet Statusänderungen, Pull Requests und Freigabe-Bedarf zurück. Tracker-Fehler werden als
 * `server.error` gemeldet und beim nächsten Durchlauf wiederholt. Aufrufe an den Tracker laufen nie in einer Datenbank-Transaktion.
 */
export class Intake {
  private timer: NodeJS.Timeout | undefined;
  private polling: Promise<void> | undefined;
  private state: IntakeState | undefined;
  /** Serialisiert Rückmeldungen und Schreibzugriffe auf den Zustand. */
  private chain: Promise<void> = Promise.resolve();
  private readonly file: string;
  private readonly off: () => void;

  constructor(private readonly deps: IntakeDeps) {
    this.file = join(deps.config.dataDir, "intake.json");
    this.off = deps.bus.on("task.status", (event) => {
      this.enqueue(() => this.onStatus(event.taskId, event.status));
    });
  }

  // ---- Zeitplan ---------------------------------------------------------

  /** Startet die regelmäßige Abfrage (Standard alle 2 Minuten); `intakePollMs = 0` schaltet sie ab. */
  start(): void {
    const { intakePollMs } = this.deps.config;
    if (this.timer || intakePollMs <= 0) return;
    this.timer = setInterval(() => void this.pollOnce(), intakePollMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.off();
    await this.polling?.catch(() => undefined);
    await this.idle();
  }

  /** Wartet, bis alle angestoßenen Rückmeldungen verarbeitet sind (für Tests und `stop`). */
  async idle(): Promise<void> {
    await this.chain;
  }

  /** Eine Runde: neue Issues holen, dann offene Rückmeldungen nachholen. Läuft schon eine, wartet der Aufruf auf diese. */
  pollOnce(): Promise<void> {
    this.polling ??= this.poll().finally(() => {
      this.polling = undefined;
    });
    return this.polling;
  }

  private async poll(): Promise<void> {
    let projects: Project[];
    try {
      projects = await this.deps.uow.read.projects.list();
    } catch (error) {
      this.deps.reportError(error, "intake");
      return;
    }
    for (const project of projects) {
      if (project.trackerPlugin === undefined || project.trackerPlugin === "") continue;
      try {
        await this.pollProject(project, project.trackerPlugin);
      } catch (error) {
        // Ein Fehler bei einem Projekt (Token, 403, Netz) hält die anderen nicht auf; `since` bleibt, der nächste Durchlauf holt dasselbe.
        this.deps.reportError(error, "intake");
      }
    }
    await this.enqueue(() => this.flush());
  }

  // ---- Abfrage ----------------------------------------------------------

  private async pollProject(project: Project, pluginName: string): Promise<void> {
    const tracker = this.deps.trackers.get(pluginName);
    if (!tracker) throw new Error(`Tracker-Plugin ${pluginName} ist nicht geladen (oder kein tracker-Plugin), Projekt ${project.name}`);
    const trackerProject = trackerProjectFromRepoUrl(project.repoUrl);
    const state = await this.load();
    const since = state.since[project.id];
    // `since` ist der Zeitpunkt VOR der Abfrage: Was währenddessen geändert wird, kommt beim nächsten Mal wieder (Duplikate fängt `externalId` ab).
    const startedAt = this.deps.now().toISOString();
    const issues = await tracker.listIssues({ project: trackerProject, label: project.intakeLabel, ...(since === undefined ? {} : { since }) });
    let failed = 0;
    for (const issue of issues) {
      try {
        await this.accept(project, issue);
      } catch (error) {
        failed++;
        this.deps.reportError(error, "intake");
      }
    }
    if (failed > 0) return; // `since` bleibt: der nächste Durchlauf holt alles erneut
    await this.enqueue(async () => {
      (await this.load()).since[project.id] = startedAt;
      await this.save();
    });
  }

  /** Legt die Aufgabe an, wenn es zu `externalId` im Projekt noch keine gibt (Prüfung und Insert in derselben Transaktion). */
  private async accept(project: Project, issue: TrackerIssue): Promise<void> {
    const { title, body } = taskFromIssue(issue);
    await this.deps.uow.run(async (tx, out) => {
      const existing = await tx.tasks.list({ projectId: project.id });
      if (existing.some((t) => t.source.kind === "tracker" && t.source.externalId === issue.externalId)) return;
      await this.deps.tasks.createTaskFrom(tx, out, { projectId: project.id, title, body, priority: 1, dependsOn: [] }, {
        kind: "tracker",
        externalId: issue.externalId,
        url: issue.url,
      });
    });
  }

  // ---- Rückmeldung ------------------------------------------------------

  private enqueue(job: () => Promise<void>): Promise<void> {
    const run = this.chain.then(job).catch((error: unknown) => this.deps.reportError(error, "intake"));
    this.chain = run;
    return run;
  }

  private async onStatus(taskId: Id, status: TaskStatus): Promise<void> {
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    if (!task || task.source.kind !== "tracker" || task.source.externalId === undefined) return;
    const project = await read.projects.get(task.projectId);
    if (!project?.trackerPlugin) return;
    const state = await this.load();
    // Je Aufgabe zählt nur der jüngste Status.
    const old = state.outbox.findIndex((e) => e.taskId === taskId && e.kind === "status");
    if (old >= 0) state.outbox.splice(old, 1);
    state.outbox.push({ taskId, kind: "status", value: status });
    await this.queueExtras(task, status, state);
    await this.save();
    await this.flush();
  }

  /** Link zum Pull Request und Freigabe-Hinweis, je höchstens einmal. */
  private async queueExtras(task: Task, status: TaskStatus, state: IntakeState): Promise<void> {
    const read = this.deps.uow.read;
    if (status === "in-review") {
      const pr = latestPullRequest(await read.runs.list({ taskId: task.id }));
      if (pr) this.once(state, `link:${task.id}:${pr.url}`, { taskId: task.id, kind: "link", value: pr.url, title: pullRequestTitle(task.title) });
    }
    if (status === "awaiting-approval" || status === "approved") {
      const plan = (await read.plans.list({ taskId: task.id })).at(-1);
      if (status === "approved") {
        // Stufe „Vorschlag“: Der Mensch startet den Build.
        const text = withMarker(`Start nötig: ${this.deps.config.webPublicUrl}/tasks/${task.id}`, "start", task.id, plan?.id);
        this.once(state, `start:${task.id}:${plan?.id ?? status}`, { taskId: task.id, kind: "comment", value: text });
      } else if (plan) {
        this.once(state, `approval:${task.id}:${plan.id}`, { taskId: task.id, kind: "comment", value: planComment(plan, task, this.deps.config.webPublicUrl) });
      } else {
        this.deps.log.warn("Aufgabe wartet auf Freigabe, aber es gibt keinen Plan: kein Kommentar im Ticket", { taskId: task.id });
      }
    }
  }

  private once(state: IntakeState, key: string, entry: OutboxEntry): void {
    if (state.reported.includes(key)) return;
    state.reported.push(key);
    state.outbox.push(entry);
  }

  /** Arbeitet die Warteschlange ab; was scheitert, bleibt liegen und wird gemeldet. */
  private async flush(): Promise<void> {
    const state = await this.load();
    if (state.outbox.length === 0) return;
    const read = this.deps.uow.read;
    const rest: OutboxEntry[] = [];
    const skipFor = new Set<Id>(); // nach einem Fehler bleibt die Reihenfolge je Aufgabe erhalten
    for (const entry of state.outbox) {
      if (skipFor.has(entry.taskId)) {
        rest.push(entry);
        continue;
      }
      try {
        const task = await read.tasks.get(entry.taskId);
        const project = task ? await read.projects.get(task.projectId) : undefined;
        const externalId = task?.source.externalId;
        if (!task || !project?.trackerPlugin || externalId === undefined) continue; // Aufgabe oder Tracker ist weg: nichts mehr zu melden
        const tracker = this.deps.trackers.get(project.trackerPlugin);
        if (!tracker) throw new Error(`Tracker-Plugin ${project.trackerPlugin} ist nicht geladen (oder kein tracker-Plugin)`);
        if (entry.kind === "status") await tracker.setStatus(externalId, entry.value);
        else if (entry.kind === "link") await tracker.link(externalId, entry.value, entry.title);
        else await tracker.comment(externalId, entry.value);
      } catch (error) {
        this.deps.reportError(error, "intake");
        skipFor.add(entry.taskId);
        rest.push(entry);
      }
    }
    // Einträge, die während der Aufrufe dazugekommen sind, gibt es nicht: alles läuft in `chain`.
    state.outbox = rest;
    await this.save();
  }

  // ---- Datei ------------------------------------------------------------

  private async load(): Promise<IntakeState> {
    if (this.state) return this.state;
    try {
      this.state = parseState(JSON.parse(await readFile(this.file, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.deps.log.warn("intake.json ist beschädigt und wird ignoriert (Start ohne since)", { message: error instanceof Error ? error.message.split("\n")[0] : String(error) });
      }
      this.state = emptyState();
    }
    return this.state;
  }

  /** Atomar: in eine temporäre Datei schreiben, dann umbenennen. */
  private async save(): Promise<void> {
    if (!this.state) return;
    // Nur die letzten Einträge merken, die Datei soll nicht unbegrenzt wachsen.
    if (this.state.reported.length > 5000) this.state.reported = this.state.reported.slice(-5000);
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(tmp, this.file);
  }
}
