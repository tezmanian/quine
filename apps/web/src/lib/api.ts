import "server-only";
import { serverFetch } from "./server-client";
import type { Plan, PluginConfigView, PluginSummary, Project, Run, RunHistory, RunView, SettingsView, TaskView } from "./types";

const enc = encodeURIComponent;

export const listProjects = (): Promise<Project[]> => serverFetch("/api/projects");
export const getProject = (id: string): Promise<Project> => serverFetch(`/api/projects/${enc(id)}`);
export const listTasks = (): Promise<TaskView[]> => serverFetch("/api/tasks");
export const getTask = (id: string): Promise<TaskView> => serverFetch(`/api/tasks/${enc(id)}`);
export const listPlans = (taskId: string): Promise<Plan[]> => serverFetch(`/api/tasks/${enc(taskId)}/plans`);
export const getRun = (id: string): Promise<RunView> => serverFetch(`/api/runs/${enc(id)}`);
/** Läufe einer Aufgabe; bei gescheiterten kommt der Patch dazu (eigene Abfrage je Lauf, die Liste des Servers bleibt unverändert). */
export async function listRuns(taskId: string): Promise<RunView[]> {
  const runs = await serverFetch<Run[]>(`/api/tasks/${enc(taskId)}/runs`);
  return Promise.all(runs.map(async (run): Promise<RunView> => (run.status === "failed" ? getRun(run.id).catch(() => ({ ...run, patch: null })) : { ...run, patch: null })));
}
export const deleteRunPatch = (runId: string): Promise<void> => serverFetch(`/api/runs/${enc(runId)}/patch`, { method: "DELETE" });
export const getRunHistory = (runId: string): Promise<RunHistory> => serverFetch(`/api/runs/${enc(runId)}/events`);
export const listPlugins = (): Promise<PluginSummary[]> => serverFetch("/api/plugins");
export const getPluginConfig = (name: string): Promise<PluginConfigView> => serverFetch(`/api/plugins/${enc(name)}/config`);
export const issueTicket = (): Promise<{ ticket: string; expiresAt: string }> => serverFetch("/api/events-ticket", { method: "POST" });

export const createProject = (body: Record<string, unknown>): Promise<Project> => serverFetch("/api/projects", { method: "POST", body });
export const updateProject = (id: string, body: Record<string, unknown>): Promise<Project> => serverFetch(`/api/projects/${enc(id)}`, { method: "PATCH", body });
export const createTask = (body: Record<string, unknown>): Promise<TaskView> => serverFetch("/api/tasks", { method: "POST", body });
export const taskAction = (id: string, action: "cancel" | "retry" | "start", body?: unknown): Promise<TaskView> =>
  serverFetch(`/api/tasks/${enc(id)}/${action}`, { method: "POST", body: body ?? {} });
export const approvePlan = (planId: string, body: Record<string, unknown>): Promise<unknown> => serverFetch(`/api/plans/${enc(planId)}/approve`, { method: "POST", body });
export const rejectPlan = (planId: string, body: Record<string, unknown>): Promise<unknown> => serverFetch(`/api/plans/${enc(planId)}/reject`, { method: "POST", body });
export const requestChanges = (taskId: string, comment: string): Promise<{ task: TaskView; prCommented: boolean }> =>
  serverFetch(`/api/tasks/${enc(taskId)}/request-changes`, { method: "POST", body: { comment } });
export const setPluginConfig = (name: string, config: Record<string, unknown>): Promise<PluginConfigView> =>
  serverFetch(`/api/plugins/${enc(name)}/config`, { method: "PUT", body: config });

export const getSettings = (): Promise<SettingsView> => serverFetch("/api/settings");
/** Teilmenge der Einstellungen ändern; `null` setzt einen Wert zurück. */
export const patchSettings = (body: Record<string, unknown>): Promise<SettingsView> => serverFetch("/api/settings", { method: "PATCH", body });
