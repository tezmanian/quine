import "server-only";
import { serverFetch } from "./server-client";
import type { Plan, PluginConfigView, PluginSummary, Project, Run, RunHistory, TaskView } from "./types";

const enc = encodeURIComponent;

export const listProjects = (): Promise<Project[]> => serverFetch("/api/projects");
export const getProject = (id: string): Promise<Project> => serverFetch(`/api/projects/${enc(id)}`);
export const listTasks = (): Promise<TaskView[]> => serverFetch("/api/tasks");
export const getTask = (id: string): Promise<TaskView> => serverFetch(`/api/tasks/${enc(id)}`);
export const listPlans = (taskId: string): Promise<Plan[]> => serverFetch(`/api/tasks/${enc(taskId)}/plans`);
export const listRuns = (taskId: string): Promise<Run[]> => serverFetch(`/api/tasks/${enc(taskId)}/runs`);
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
