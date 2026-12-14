import { z } from "zod";
import type { Task } from "@quine/plugin-sdk";
import { denial } from "../access.js";
import { auditActionOf, auditActorOf } from "../audit-log.js";
import { ApiError, notFound } from "../errors.js";
import type { Right } from "../roles.js";
import { scrubText } from "./limits.js";
import type { McpTool, ToolContext } from "./tools.js";

/**
 * Schreibende Werkzeuge des MCP-Servers, Baustein B (Entscheidung 0032). Sie gibt es nur mit `mcp.write` (`server.ts`). Jedes
 * ruft denselben Dienst wie die REST-Route (`routes`, die Rolle der Route gilt) und prüft zusätzlich das Recht im Projekt der
 * Aufgabe bzw. des Plans (Entscheidung 0038; die Token-Grenze steckt schon in der wirksamen Rolle). Kein Zugang ⇒ „nicht gefunden“,
 * fehlendes Recht ⇒ `forbidden`. Es gibt bewusst weder Merge noch Push. Jeder Aufruf kommt ins Audit-Log (Akteur `token`, Detail
 * „über MCP“, nie Werte von Einstellungen); Verlauf und Begründungen nennen „über MCP (Token <Name>) von <Benutzer>“.
 */

const MAX_NAME = 60;
const MAX_REASON = 2000;
const id = z.string().trim().min(1).max(200);

/** Verlaufstext „über MCP (Token <Name>) von <Benutzer>“; der Name des Tokens ist geschwärzt und gekürzt. */
export function mcpVia(ctx: Pick<ToolContext, "quine" | "actor" | "tokenName">): string {
  const scrub = (text: string, max: number): string => {
    const clean = scrubText(text, ctx.quine.secrets()).replace(/\s+/g, " ").trim();
    return clean.length > max ? `${clean.slice(0, max)}…` : clean;
  };
  return `über MCP (Token ${scrub(ctx.tokenName, MAX_NAME)}) von ${scrub(ctx.actor.displayName, MAX_NAME)}`;
}

/** Freitext (optional) mit dem Hinweis „über MCP …“ am Ende */
const withVia = (ctx: ToolContext, text: string | undefined): string => (text === undefined || text === "" ? mcpVia(ctx) : `${text}\n\n${mcpVia(ctx)}`);

function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new ApiError(400, "invalid_request", `${key} muss ein Text sein`);
  const trimmed = value.trim();
  if (trimmed.length > MAX_REASON) throw new ApiError(400, "invalid_request", `${key} darf höchstens ${MAX_REASON} Zeichen lang sein`);
  return trimmed === "" ? undefined : trimmed;
}

/** Aufgabe laden und das Recht im Projekt prüfen (404 ohne Zugang, 403 ohne Recht) */
async function taskFor(ctx: ToolContext, taskId: string, right: Right): Promise<Task> {
  const task = await ctx.quine.storage.tasks.get(taskId);
  if (!task) throw notFound("Aufgabe", taskId);
  const refused = denial(ctx.quine.access, ctx.actor, right, task.projectId, "Aufgabe", taskId);
  if (refused) throw refused;
  return task;
}

/** Eintrag im Audit-Log; ein Fehler dabei bricht den Aufruf nicht ab. Der Akteur ist das Token (nie sein Klartext). */
async function audit(ctx: ToolContext, entry: { route: string; type: string; id: string; projectId?: string; error?: unknown }): Promise<void> {
  const { quine, actor } = ctx;
  const error = entry.error instanceof ApiError ? entry.error : undefined;
  const status = entry.error === undefined ? 200 : (error?.status ?? 409);
  const result = entry.error === undefined ? "ok" : status === 401 || status === 403 || status === 404 ? "denied" : "failed";
  try {
    await quine.audit.record({
      actor: auditActorOf(actor),
      action: auditActionOf(entry.route),
      ...(entry.projectId === undefined ? {} : { projectId: entry.projectId }),
      target: { type: entry.type, id: entry.id },
      result,
      status,
      ...(result === "ok" ? {} : { code: error?.code ?? "invalid_state" }),
      detail: "über MCP",
    });
  } catch (failure) {
    quine.reportError(failure, "audit");
  }
}

/** Führt die Aktion aus und schreibt das Audit-Log (ok, abgewiesen oder fehlgeschlagen); der Fehler geht weiter an den Aufrufer. */
async function audited<T>(ctx: ToolContext, entry: { route: string; type: string; id: string; projectId: () => string | undefined }, action: () => Promise<T>): Promise<T> {
  const base = (): { route: string; type: string; id: string; projectId?: string } => {
    const projectId = entry.projectId();
    return { route: entry.route, type: entry.type, id: entry.id, ...(projectId === undefined ? {} : { projectId }) };
  };
  try {
    const out = await action();
    await audit(ctx, base());
    return out;
  } catch (error) {
    await audit(ctx, { ...base(), error });
    throw error;
  }
}

interface TaskToolSpec {
  name: string;
  description: string;
  route: string;
  destructive: boolean;
  idempotent: boolean;
  extra?: z.ZodRawShape;
  act(ctx: ToolContext, task: Task, args: Record<string, unknown>): Promise<unknown>;
}

function taskTool(spec: TaskToolSpec): McpTool {
  return {
    name: spec.name,
    description: spec.description,
    routes: [spec.route],
    right: "task.manage",
    write: true,
    destructive: spec.destructive,
    idempotent: spec.idempotent,
    input: { taskId: id, ...(spec.extra ?? {}) },
    run: async (ctx, args) => {
      const taskId = String(args["taskId"]);
      let projectId: string | undefined;
      return audited(ctx, { route: spec.route, type: "task", id: taskId, projectId: () => projectId }, async () => {
        const task = await taskFor(ctx, taskId, "task.manage");
        projectId = task.projectId;
        await spec.act(ctx, task, args);
        const fresh = (await ctx.quine.storage.tasks.get(taskId)) ?? task;
        return ctx.model.taskView(ctx.quine.storage, fresh);
      });
    },
  };
}

interface PlanToolSpec {
  name: string;
  description: string;
  route: string;
  destructive: boolean;
  extra: z.ZodRawShape;
  act(ctx: ToolContext, planId: string, args: Record<string, unknown>): Promise<{ plan: unknown; task: Task }>;
}

function planTool(spec: PlanToolSpec): McpTool {
  return {
    name: spec.name,
    description: spec.description,
    routes: [spec.route],
    right: "plan.approve",
    write: true,
    destructive: spec.destructive,
    idempotent: false,
    input: { planId: id, ...spec.extra },
    run: async (ctx, args) => {
      const planId = String(args["planId"]);
      let projectId: string | undefined;
      return audited(ctx, { route: spec.route, type: "plan", id: planId, projectId: () => projectId }, async () => {
        const plan = await ctx.quine.storage.plans.get(planId);
        const task = plan ? await ctx.quine.storage.tasks.get(plan.taskId) : undefined;
        if (!plan || !task) throw notFound("Plan", planId);
        const refused = denial(ctx.quine.access, ctx.actor, "plan.approve", task.projectId, "Plan", planId);
        if (refused) throw refused;
        projectId = task.projectId;
        const out = await spec.act(ctx, planId, args);
        return { plan: out.plan, task: await ctx.model.taskView(ctx.quine.storage, out.task) };
      });
    },
  };
}

/** Projekt laden und `project.configure` prüfen */
async function projectFor(ctx: ToolContext, projectId: string): Promise<void> {
  if (!ctx.quine.access.canSee(ctx.actor, projectId) || !(await ctx.quine.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
  const refused = denial(ctx.quine.access, ctx.actor, "project.configure", projectId, "Projekt", projectId);
  if (refused) throw refused;
}

/** Setzt oder löscht (`value` = `null`) genau einen Wert des Registers im Projekt; im Audit steht nur der Schlüssel. */
function settingTool(name: string, description: string, reset: boolean): McpTool {
  const route = "PATCH /api/projects/:id/settings";
  return {
    name,
    description,
    routes: [route],
    right: "project.configure",
    write: true,
    destructive: true,
    idempotent: true,
    input: { projectId: id, key: z.string().trim().min(1).max(100), ...(reset ? {} : { value: z.union([z.string().max(10_000), z.number(), z.boolean(), z.array(z.string().max(1000)).max(200)]) }) },
    run: async (ctx, args) => {
      const projectId = String(args["projectId"]);
      const key = String(args["key"]);
      return audited(ctx, { route, type: "project", id: projectId, projectId: () => projectId }, async () => {
        await projectFor(ctx, projectId);
        // Nur Schlüssel des Registers: Projektfelder (Name, Repository …) und unbekannte Schlüssel ergeben 400 (strenges Schema).
        const values = ctx.quine.settings.parseProjectValues({ [key]: reset ? null : args["value"] });
        // Wie PATCH /api/projects/:id/settings: `planning.split = suggest` nur mit einem Tracker, der Teil-Tickets anlegen kann
        if (values["planning.split"] === "suggest") {
          const project = await ctx.quine.storage.projects.get(projectId);
          if (project) await ctx.quine.taskSplits.assertCanEnable(project);
        }
        await ctx.quine.settings.updateProjectValues(projectId, values, ctx.actor);
        return ctx.model.projectSettings(projectId);
      });
    },
  };
}

const planStep = (ctx: ToolContext, args: Record<string, unknown>): { by: string; comment: string } => ({ by: ctx.actor.id, comment: withVia(ctx, optionalText(args, "comment")) });

export const WRITE_TOOLS: readonly McpTool[] = [
  planTool({
    name: "approve_plan",
    description: "Gibt den offenen Plan einer Aufgabe frei (optional mit Kommentar und der Kennung einer anderen Variante der Planer). Verlangt die Rolle Maintainer im Projekt.",
    route: "POST /api/plans/:id/approve",
    destructive: false,
    extra: { comment: z.string().max(MAX_REASON).optional(), variantId: z.string().trim().min(1).max(100).optional() },
    act: (ctx, planId, args) => {
      const decision = planStep(ctx, args);
      const variantId = optionalText(args, "variantId");
      return variantId === undefined ? ctx.quine.tasks.approvePlan(planId, decision) : ctx.quine.tasks.approveVariant(planId, variantId, decision);
    },
  }),
  planTool({
    name: "reject_plan",
    description: "Lehnt den offenen Plan einer Aufgabe ab; die Aufgabe wird neu geplant. Die Begründung (reason, 1 bis 2000 Zeichen) ist Pflicht. Verlangt die Rolle Maintainer im Projekt.",
    route: "POST /api/plans/:id/reject",
    destructive: true,
    extra: { reason: z.string().max(MAX_REASON).optional() },
    act: (ctx, planId, args) => {
      const reason = optionalText(args, "reason");
      if (reason === undefined) throw new ApiError(400, "invalid_request", "Begründung (reason) ist Pflicht");
      return ctx.quine.tasks.rejectPlan(planId, { by: ctx.actor.id, comment: withVia(ctx, reason) });
    },
  }),
  taskTool({
    name: "pause_task",
    description: "Pausiert eine Aufgabe (kein neuer Job; ein laufender Job endet normal). Idempotent. Verlangt die Rolle Mitglied im Projekt.",
    route: "POST /api/tasks/:id/pause",
    destructive: false,
    idempotent: true,
    act: async (ctx, task) => void (await ctx.quine.tasks.pauseTask(task.id, mcpVia(ctx))),
  }),
  taskTool({
    name: "resume_task",
    description: "Setzt eine pausierte Aufgabe fort. Idempotent. Verlangt die Rolle Mitglied im Projekt.",
    route: "POST /api/tasks/:id/resume",
    destructive: false,
    idempotent: true,
    act: async (ctx, task) => void (await ctx.quine.tasks.resumeTask(task.id)),
  }),
  taskTool({
    name: "restart_task",
    description: "Startet eine fehlgeschlagene oder abgebrochene Aufgabe neu (wie „Wiederholen“ in der Web-UI). Verlangt die Rolle Mitglied im Projekt.",
    route: "POST /api/tasks/:id/retry",
    destructive: false,
    idempotent: false,
    act: async (ctx, task) => void (await ctx.quine.tasks.retryTask(task.id)),
  }),
  taskTool({
    name: "cancel_task",
    description: "Bricht eine Aufgabe ab (Endzustand; laufende Läufe werden beendet). Optional mit Begründung (reason, höchstens 2000 Zeichen). Verlangt die Rolle Mitglied im Projekt.",
    route: "POST /api/tasks/:id/cancel",
    destructive: true,
    idempotent: false,
    extra: { reason: z.string().max(MAX_REASON).optional() },
    act: async (ctx, task, args) => void (await ctx.quine.tasks.cancelTask(task.id, withVia(ctx, optionalText(args, "reason")))),
  }),
  taskTool({
    name: "archive_task",
    description: "Archiviert eine Aufgabe von Hand (nur wenn nichts aktiv ist und nichts vom Menschen gebraucht wird). Idempotent. Verlangt die Rolle Mitglied im Projekt.",
    route: "POST /api/tasks/:id/archive",
    destructive: true,
    idempotent: true,
    act: async (ctx, task) => void (await ctx.quine.tasks.archiveTask(task.id, mcpVia(ctx))),
  }),
  taskTool({
    name: "restore_task",
    description: "Holt eine archivierte Aufgabe zurück. Idempotent. Verlangt die Rolle Mitglied im Projekt.",
    route: "POST /api/tasks/:id/unarchive",
    destructive: false,
    idempotent: true,
    act: async (ctx, task) => void (await ctx.quine.tasks.restoreTask(task.id, mcpVia(ctx))),
  }),
  settingTool(
    "set_project_setting",
    "Setzt eine Einstellung des Projekts (key aus dem Register, siehe get_project; value passend zum Typ). Überschreibt den bisherigen Wert. Projektfelder wie Name oder Repository sind nicht änderbar. Verlangt die Rolle Maintainer im Projekt.",
    false,
  ),
  settingTool(
    "reset_project_setting",
    "Setzt eine Einstellung des Projekts zurück auf Standard bzw. den globalen Wert (key aus dem Register). Verlangt die Rolle Maintainer im Projekt.",
    true,
  ),
];
