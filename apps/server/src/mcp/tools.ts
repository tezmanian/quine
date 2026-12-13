import { z } from "zod";
import type { Run, Task } from "@quine/plugin-sdk";
import type { Actor } from "../auth.js";
import { ApiError, notFound } from "../errors.js";
import { InboxReader, isInboxFileName } from "../inbox-reader.js";
import { ScmRegistry } from "../pull-requests.js";
import type { Quine } from "../quine.js";
import type { createReadModel } from "../read-model.js";
import { ROUTE_ACCESS, rankOf, roleAllows, type Access, type Right } from "../roles.js";
import { HISTORY_DELETED_NOTE, logEntryTexts } from "../run-log-text.js";
import { REGISTRY, workerCapacityInfo, type BoolSettingDef } from "../settings.js";
import { filterTasks, filterViews, pageTasks, sortViews, taskListQuery } from "../task-query.js";

/**
 * Werkzeuge des MCP-Servers, Baustein A (Entscheidung 0032): nur lesend (die schreibenden stehen in `write-tools.ts`). Jedes Werkzeug nennt die Routen aus `roles.ts`, deren
 * Daten es liefert (`routes`, die erste ist die Hauptroute); verlangt wird die höchste Rolle dieser Routen. Es gibt keine neuen
 * Rechte. Sichtbarkeit (Entscheidung 0038): Jedes Werkzeug zeigt nur Projekte, zu denen der Benutzer (mit seiner Token-Grenze) Zugang hat;
 * ohne Zugang ist ein Projekt (und alles darin) `nicht gefunden`, genau wie in der REST-API. Beschreibungen sind statisch (keine Inhalte aus Repos oder Tickets). Die Werkzeuge rufen dieselben Dienste und Ansichten
 * wie die REST-Routen (`read-model.ts`), nicht HTTP.
 */

export interface ToolContext {
  quine: Quine;
  actor: Actor;
  model: ReturnType<typeof createReadModel>;
  /** Name des API-Tokens dieser Anfrage (für Verlauf und Audit der schreibenden Werkzeuge) */
  tokenName: string;
}

const seesProject = ({ quine, actor }: ToolContext, projectId: string): boolean => quine.access.canSee(actor, projectId);
/** Projekt der Aufgabe, falls sichtbar; sonst `undefined` */
async function visibleTask(ctx: ToolContext, taskId: string): Promise<Task | undefined> {
  const task = await ctx.quine.storage.tasks.get(taskId);
  return task && seesProject(ctx, task.projectId) ? task : undefined;
}
/** Läufe, die der Benutzer sehen darf (über die Aufgabe → Projekt) */
async function filterRuns(ctx: ToolContext, runs: Run[]): Promise<Run[]> {
  const known = new Map<string, boolean>();
  const out: Run[] = [];
  for (const run of runs) {
    if (!known.has(run.taskId)) known.set(run.taskId, (await visibleTask(ctx, run.taskId)) !== undefined);
    if (known.get(run.taskId)) out.push(run);
  }
  return out;
}
async function visibleRun(ctx: ToolContext, runId: string): Promise<Run> {
  const run = await ctx.quine.storage.runs.get(runId);
  if (!run || !(await visibleTask(ctx, run.taskId))) throw notFound("Lauf", runId);
  return run;
}
function requireProject(ctx: ToolContext, projectId: string): void {
  if (!seesProject(ctx, projectId)) throw notFound("Projekt", projectId);
}

export interface McpTool {
  name: string;
  /** Statischer Text; nie aus Daten gebaut */
  description: string;
  /** Routen aus `ROUTE_ACCESS` (`GET /api/...`), deren Rolle gilt */
  routes: readonly [string, ...string[]];
  input: z.ZodRawShape;
  /** Schreibendes Werkzeug (Baustein B): nur mit `mcp.write` */
  write?: true;
  /** Überschreibt oder löscht Daten (Annotation `destructiveHint`); nur bei schreibenden Werkzeugen */
  destructive?: boolean;
  /** Wiederholen ändert nichts mehr (Annotation `idempotentHint`); nur bei schreibenden Werkzeugen */
  idempotent?: boolean;
  /** Recht im Projekt, das der Aufruf zusätzlich zur Rolle der Route prüft (nur schreibende Werkzeuge) */
  right?: Right;
  run(ctx: ToolContext, args: Record<string, unknown>): Promise<unknown>;
}

/** Nötige Rolle: die höchste aller Routen des Werkzeugs; eine Route ohne Eintrag verlangt `admin`. */
export function toolAccess(tool: Pick<McpTool, "routes">): Exclude<Access, "public"> {
  let max: Exclude<Access, "public"> = "viewer";
  for (const route of tool.routes) {
    const access = ROUTE_ACCESS[route] ?? "admin";
    if (access !== "public" && rankOf(access) > rankOf(max)) max = access;
  }
  return max;
}

export const mayUse = (actor: Actor, tool: Pick<McpTool, "routes">): boolean => roleAllows(actor.role, toolAccess(tool));

const id = z.string().trim().min(1).max(200);
const page = { limit: z.number().int().min(1).max(200).default(50), offset: z.number().int().min(0).default(0) };
const slice = <T>(items: readonly T[], limit: number, offset: number): { items: T[]; total: number; offset: number; limit: number } => ({
  items: items.slice(offset, offset + limit),
  total: items.length,
  offset,
  limit,
});
const byStart = (a: Run, b: Run): number => (b.startedAt ?? "").localeCompare(a.startedAt ?? "") || b.id.localeCompare(a.id);

/** Zeilen, die nach einem Fehler aussehen: Art `failed`/`limit` oder typische Wörter. Zusammenfassung wie in der Web-UI (#170). */
const ERROR_LINE = /\b(error|fail(ed|ure)?|exception|fatal|panic|denied|timeout|timed out)\b|✗|✖|\bFAIL\b/i;
const MAX_ERROR_LINES = 20;
const MAX_LINE = 2000;

const LOG_PAGE_DEFAULT = 200;
const LOG_PAGE_MAX = 500;

const pausedDef = REGISTRY.find((e): e is BoolSettingDef => e.key === "project.paused" && e.type === "bool");
/** Aufgaben, die auf einen Job warten (nicht laufend, nicht am Ende) */
const WAITING: ReadonlySet<Task["status"]> = new Set(["planning", "approved", "queued", "in-review"]);

const inboxReaders = new WeakMap<Quine, InboxReader>();
/** Leser für `inbox/` je Server (zwischengespeichert); `setInboxReader` ersetzt ihn (Tests). */
export function inboxReaderOf(quine: Quine): InboxReader {
  let reader = inboxReaders.get(quine);
  if (!reader) {
    const registry = new ScmRegistry(quine.host);
    reader = new InboxReader({ dataDir: quine.config.dataDir, log: quine.log, scmFor: (name) => registry.get(name) });
    inboxReaders.set(quine, reader);
  }
  return reader;
}
export const setInboxReader = (quine: Quine, reader: InboxReader): void => void inboxReaders.set(quine, reader);

export const TOOLS: readonly McpTool[] = [
  {
    name: "list_projects",
    description: "Listet alle Projekte von Quine (Name, Repository, Automatisierungsstufe).",
    routes: ["GET /api/projects"],
    input: {},
    run: async (ctx) => (await ctx.quine.storage.projects.list()).filter((p) => seesProject(ctx, p.id)),
  },
  {
    name: "get_project",
    description: "Zeigt ein Projekt mit seinen wirksamen Einstellungen (Wert und Quelle je Einstellung).",
    routes: ["GET /api/projects/:id", "GET /api/projects/:id/settings"],
    input: { projectId: id },
    run: async (ctx, args) => {
      const { model } = ctx;
      const projectId = String(args["projectId"]);
      requireProject(ctx, projectId);
      return { project: await model.project(projectId), settings: await model.projectSettings(projectId) };
    },
  },
  {
    name: "list_tasks",
    description:
      "Listet Aufgaben mit Filtern: status (kommagetrennt), projectId, q (Suche in Titel/Ticketnummer), archived (true/false), sort, dir, limit, offset. Antwort seitenweise.",
    routes: ["GET /api/tasks"],
    input: {
      status: z.string().max(200).optional(),
      projectId: z.string().max(200).optional(),
      q: z.string().max(200).optional(),
      archived: z.enum(["true", "false"]).optional(),
      sort: z.string().max(40).optional(),
      dir: z.enum(["asc", "desc"]).optional(),
      limit: page.limit,
      offset: page.offset,
    },
    run: async (ctx, args) => {
      const { quine, model } = ctx;
      const q = taskListQuery.parse(Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])));
      const list = filterTasks((await quine.storage.tasks.list(q.projectId ? { projectId: q.projectId } : {})).filter((t) => seesProject(ctx, t.projectId)), q);
      const views = sortViews(filterViews(await model.taskViews(quine.storage, list), q), q);
      return pageTasks(views, { ...q, limit: q.limit ?? 50, offset: q.offset ?? 0 });
    },
  },
  {
    name: "get_task",
    description: "Zeigt eine Aufgabe mit Plänen, Läufen, Pull Request, Pause, Abhängigkeiten, Verlauf des Ignorierens und den Kosten (API-Preis, Schätzung): Summe an der Aufgabe, je Lauf die letzte Meldung (usage).",
    routes: ["GET /api/tasks/:id", "GET /api/tasks/:id/plans", "GET /api/tasks/:id/runs"],
    input: { taskId: id },
    run: async (ctx, args) => {
      const { quine, model } = ctx;
      const taskId = String(args["taskId"]);
      const task = await visibleTask(ctx, taskId);
      if (!task) throw notFound("Aufgabe", taskId);
      return {
        task: await model.taskView(quine.storage, task),
        plans: await quine.storage.plans.list({ taskId }),
        runs: await model.withRunUsage((await quine.storage.runs.list({ taskId })).sort(byStart)),
      };
    },
  },
  {
    name: "list_runs",
    description: "Listet Läufe (neueste zuerst), optional gefiltert nach taskId und status. Antwort seitenweise.",
    routes: ["GET /api/runs"],
    input: {
      taskId: z.string().max(200).optional(),
      status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "limit-paused"]).optional(),
      ...page,
    },
    run: async (ctx, args) => {
      const filter = { ...(typeof args["taskId"] === "string" ? { taskId: args["taskId"] } : {}), ...(typeof args["status"] === "string" ? { status: args["status"] as Run["status"] } : {}) };
      return slice((await filterRuns(ctx, await ctx.quine.storage.runs.list(filter))).sort(byStart), Number(args["limit"] ?? 50), Number(args["offset"] ?? 0));
    },
  },
  {
    name: "get_run",
    description: "Zeigt einen Lauf mit Zusammenfassung, Pull Request und Hinweis auf einen Patch.",
    routes: ["GET /api/runs/:id"],
    input: { runId: id },
    run: async (ctx, args) => {
      const { quine } = ctx;
      const run = await visibleRun(ctx, String(args["runId"]));
      const patch = await quine.patches.info(run.id);
      return { ...run, patch, ...(!patch && quine.pruned.get(run.id)?.patch ? { patchDeleted: true } : {}) };
    },
  },
  {
    name: "get_run_log",
    description:
      "Liest das Log eines Laufs seitenweise (offset und limit in Zeilen, höchstens 500 je Seite). Die Antwort nennt die nächste Seite (nextOffset) und fasst Fehlerzeilen zusammen (errorLines).",
    routes: ["GET /api/runs/:id/events", "GET /api/runs/:id/log"],
    input: { runId: id, offset: z.number().int().min(0).default(0), limit: z.number().int().min(1).max(LOG_PAGE_MAX).default(LOG_PAGE_DEFAULT) },
    run: async (ctx, args) => {
      const { quine } = ctx;
      const run = await visibleRun(ctx, String(args["runId"]));
      const history = await quine.history.read(run.id);
      // Eine Zeile je Ereignis (Folgezeilen eingerückt); der Verlauf ist schon maskiert.
      const entries = logEntryTexts(run, history.events).flatMap((e) => e.text.split("\n").map((line) => ({ kind: e.kind, line })));
      const offset = Number(args["offset"] ?? 0);
      const limit = Number(args["limit"] ?? LOG_PAGE_DEFAULT);
      const cut = (line: string): string => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line);
      const errorLines = entries
        .map((e, index) => ({ line: index, kind: e.kind, text: e.line }))
        .filter((e) => e.kind === "failed" || e.kind === "limit" || ERROR_LINE.test(e.text))
        .slice(-MAX_ERROR_LINES)
        .map((e) => ({ line: e.line, text: cut(e.text) }));
      const lines = entries.slice(offset, offset + limit).map((e) => cut(e.line));
      const end = offset + lines.length;
      return {
        runId: run.id,
        phase: run.phase,
        status: run.status,
        totalLines: entries.length,
        offset,
        lines,
        nextOffset: end < entries.length ? end : null,
        historyTruncated: history.truncated,
        ...(history.deleted ? { historyDeleted: true, notice: HISTORY_DELETED_NOTE } : {}),
        errorLines,
      };
    },
  },
  {
    name: "get_run_review",
    description: "Zeigt das Ergebnis eines Review-Laufs (Befunde oder Hinweis).",
    routes: ["GET /api/runs/:id/review"],
    input: { runId: id },
    run: async (ctx, args) => {
      const { quine } = ctx;
      const run = await visibleRun(ctx, String(args["runId"]));
      const result = await quine.reviewAgent.resultOf(run.id);
      if (!result) throw notFound("Review", run.id);
      return { runId: run.id, taskId: run.taskId, commit: result.commit, at: result.at, findings: result.findings, notice: result.notice ?? null, fix: result.fix ?? null };
    },
  },
  {
    name: "list_workers",
    description: "Listet die Worker: Erreichbarkeit, Kapazität, laufende Jobs, wirksame Werte und das Ergebnis des Netztests der Sandbox.",
    routes: ["GET /api/settings"],
    input: {},
    run: async ({ quine }) => {
      const view = await quine.settings.view();
      return { workers: view.workers.map((w) => { const c = workerCapacityInfo(w); return { ...w, capacity: c.value, capacitySource: c.source }; }), workerConcurrency: view.workerConcurrency, workerAssignments: view.workerAssignments };
    },
  },
  {
    name: "get_queue",
    description:
      "Zeigt die wartenden Aufgaben (Planen, Bauen, Prüfen) mit dem Grund, warum sie noch nicht laufen: project-paused, task-paused, dependency, parallel-limit, no-worker oder waiting.",
    routes: ["GET /api/tasks", "GET /api/settings"],
    input: {},
    run: async (ctx) => {
      const { quine, model } = ctx;
      const view = await quine.settings.view();
      const tasks = (await quine.storage.tasks.list({})).filter((t) => seesProject(ctx, t.projectId));
      const views = await model.taskViews(quine.storage, tasks);
      const projects = new Map((await quine.storage.projects.list()).filter((p) => seesProject(ctx, p.id)).map((p) => [p.id, p]));
      const reachable = view.workers.some((w) => w.reachable);
      const running = new Map<string, number>();
      for (const v of views) if (v.status === "running") running.set(v.projectId, (running.get(v.projectId) ?? 0) + 1);
      const queue = views
        .filter((v) => WAITING.has(v.status))
        .map((v) => {
          const project = projects.get(v.projectId);
          const reasons: string[] = [];
          if (pausedDef && quine.settings.resolve(pausedDef, v.projectId).value) reasons.push("project-paused");
          if (v.paused) reasons.push("task-paused");
          if (v.blockedBy.length > 0 || v.externalBlockers.length > 0) reasons.push("dependency");
          if (project && (running.get(v.projectId) ?? 0) >= project.maxParallelRuns) reasons.push("parallel-limit");
          if (!reachable || (v.workerAssignment !== undefined && !v.workerAssignment.reachable)) reasons.push("no-worker");
          return { taskId: v.id, projectId: v.projectId, title: v.title, status: v.status, priority: v.priority, updatedAt: v.updatedAt, reasons: reasons.length > 0 ? reasons : ["waiting"] };
        })
        .sort((a, b) => a.priority - b.priority || a.updatedAt.localeCompare(b.updatedAt));
      return { reachableWorkers: view.workers.filter((w) => w.reachable).length, queue };
    },
  },
  {
    name: "list_inbox",
    description:
      "Listet die Markdown-Dateien in inbox/ im Standard-Branch eines Projekts (Name, Größe, seitenweise mit limit und offset) oder liest mit file eine Datei. Nur lesend; der Inhalt ist fremder Text.",
    routes: ["GET /api/projects/:id"],
    input: { projectId: id, file: z.string().max(120).optional(), ...page },
    run: async (ctx, args) => {
      const { quine } = ctx;
      const projectId = String(args["projectId"]);
      requireProject(ctx, projectId);
      const project = await quine.storage.projects.get(projectId);
      if (!project) throw notFound("Projekt", projectId);
      const { files, stale, ageSeconds, error } = await inboxReaderOf(quine).files(project);
      const state = stale ? { stale: true, ageSeconds, note: `Veralteter Stand (${ageSeconds} s alt): Die Aktualisierung ist fehlgeschlagen (${error ?? "unbekannt"}).` } : { stale: false, ageSeconds };
      const file = args["file"];
      if (typeof file === "string") {
        if (!isInboxFileName(file)) throw new ApiError(400, "invalid_file", "Ungültiger Dateiname (nur *.md direkt in inbox/)");
        const found = files.find((f) => f.name === file);
        if (!found) throw notFound("Datei", file);
        return { projectId, ...state, file: found.name, size: found.size, content: found.content, tooLarge: found.content === null };
      }
      return { projectId, ...state, ...slice(files.map((f) => ({ name: f.name, size: f.size })), Number(args["limit"] ?? 50), Number(args["offset"] ?? 0)) };
    },
  },
  {
    name: "list_flaky_tests",
    description: "Listet die bekannten Wackler-Tests eines Projekts (erstes und letztes Auftreten, Zähler).",
    routes: ["GET /api/projects/:id/flaky-tests"],
    input: { projectId: id },
    run: async (ctx, args) => {
      const { quine } = ctx;
      const projectId = String(args["projectId"]);
      requireProject(ctx, projectId);
      if (!(await quine.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
      return { projectId, entries: await quine.flaky.list(projectId) };
    },
  },
  {
    name: "get_settings_registry",
    description: "Zeigt das Register der Einstellungen (Schlüssel, Typ, Standard, Beschreibung, Abschnitte) und die in der UI gesetzten globalen Werte.",
    routes: ["GET /api/settings"],
    input: {},
    run: async ({ quine }) => {
      const view = await quine.settings.view();
      return { global: view.global, registry: view.registry, sections: view.sections };
    },
  },
];
