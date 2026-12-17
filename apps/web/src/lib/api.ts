import "server-only";
import type { RunOverrideBody } from "./run-override";
import { ServerError, serverFetch, serverFetchStream } from "./server-client";
import type { ChatAccountView, ChatBindCode } from "./chat-accounts";
import type {
  SkillDetailView,
  SkillFilesView,
  SkillPreview,
  SkillSummary,
} from "./skills";
import type { MainRedAlert } from "./auto-merge";
import type {
  ApiTokenView,
  CreatedApiToken,
} from "./api-tokens";
import type {
  SavedView,
  ViewScope as SavedViewScope,
} from "./saved-views";
import type {
  AgentDefaultsView,
  AgentField,
  AgentFields,
  AgentHistoryEntry,
  AgentRoleId,
  AgentSecretTestView,
  AgentSecretsView,
  AgentsView,
  AuditPageView,
  AutomationInputBody,
  AutomationRunView,
  AutomationView,
  AutomationsView,
  ChangesView,
  ChatOrigin,
  ClarificationView,
  CockpitView,
  EvidenceView,
  FlakyTestEntry,
  FollowUpView,
  LearningOverview,
  McpServersView,
  McpServerView,
  McpTestView,
  MemberHistoryEntry,
  MemberView,
  MeView,
  OneTimePasswordResult,
  Plan,
  PlanReviewView,
  PluginConfigView,
  PluginHistoryEntry,
  PluginSummary,
  Project,
  ProjectAgentEntry,
  ProjectQualityView,
  ProjectRoleName,
  ProjectSettingsView,
  ProjectUsageView,
  ProposalView,
  ProposalsOverview,
  ProviderInfo,
  QueueView,
  ReviewStatsOverview,
  Run,
  RunHistory,
  RunReview,
  RunView,
  SecretMeta,
  SecretsView,
  SessionResult,
  SettingsView,
  StageStatsView,
  StartLoginResult,
  SystemPauseView,
  TaskView,
  UserName,
  UserRoleName,
  UserView,
  VersionInfo,
  WorkerAssignment,
  WorkerMetrics,
} from "./types";

import type {
  ProjectRepo,
  ProjectRepos,
  PluginCheckResult,
  RepoCheckResult,
} from "./types";
import type {
  NotificationTargetView,
  NotificationTestResult,
  NotificationsView,
} from "./notifications";

const enc = encodeURIComponent;

export const listProjects = (): Promise<Project[]> => serverFetch("/api/projects");
export const getProject = (id: string): Promise<Project & { autoMergeAlert?: MainRedAlert; workerAssignment?: WorkerAssignment }> => serverFetch(`/api/projects/${enc(id)}`);
export const listTasks = (): Promise<TaskView[]> => serverFetch("/api/tasks");
export const getTask = (id: string): Promise<TaskView> => serverFetch(`/api/tasks/${enc(id)}`);
export const listPlans = (taskId: string): Promise<Plan[]> => serverFetch(`/api/tasks/${enc(taskId)}/plans`);
export const getRun = (id: string): Promise<RunView> => serverFetch(`/api/runs/${enc(id)}`);
/** Läufe einer Aufgabe; bei gescheiterten kommt der Patch dazu (eigene Abfrage je Lauf, die Liste des Servers bleibt unverändert). */
export async function listRuns(taskId: string): Promise<RunView[]> {
  const runs = await serverFetch<Run[]>(`/api/tasks/${enc(taskId)}/runs`);
  return Promise.all(runs.map(async (run): Promise<RunView> => (run.status === "failed" ? getRun(run.id).catch(() => ({ ...run, patch: null })) : { ...run, patch: null })));
}
/** Befunde des Review-Agenten zu einem Lauf; `undefined`, wenn es keine gibt (404). */
export async function getRunReview(runId: string): Promise<RunReview | undefined> {
  try {
    return await serverFetch<RunReview>(`/api/runs/${enc(runId)}/review`);
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) return undefined;
    throw error;
  }
}
export const deleteRunPatch = (runId: string): Promise<void> => serverFetch(`/api/runs/${enc(runId)}/patch`, { method: "DELETE" });
export const getRunHistory = (runId: string): Promise<RunHistory> => serverFetch(`/api/runs/${enc(runId)}/events`);
export const listPlugins = (): Promise<PluginSummary[]> => serverFetch("/api/plugins");
/** Legt den ersten Admin an (nur ohne Benutzer); gilt nach einem Neustart des Servers. */
export const createFirstAdmin = (login: string, password: string): Promise<{ login: string; restartRequired: boolean }> =>
  serverFetch("/api/plugins/@quine/plugin-auth-local/first-admin", { method: "POST", body: { login, password } });
/** Letzte Änderungen eines Plugins aus dem Audit-Log (nur admin); ohne Recht oder bei älterem Server: `null` (Block ausblenden) */
export const getPluginHistory = async (name: string): Promise<PluginHistoryEntry[] | null> => {
  try {
    return await serverFetch<PluginHistoryEntry[]>(`/api/plugins/${enc(name)}/history`);
  } catch (error) {
    if (error instanceof ServerError && (error.status === 403 || error.status === 404)) return null;
    throw error;
  }
};
export const getPluginConfig = (name: string): Promise<PluginConfigView> => serverFetch(`/api/plugins/${enc(name)}/config`);
export const issueTicket = (): Promise<{ ticket: string; expiresAt: string }> =>
  serverFetch("/api/events-ticket", { method: "POST", redirectOn401: false });

export const createProject = (body: Record<string, unknown>): Promise<Project> => serverFetch("/api/projects", { method: "POST", body });
export const updateProject = (id: string, body: Record<string, unknown>): Promise<Project> => serverFetch(`/api/projects/${enc(id)}`, { method: "PATCH", body });
export const createTask = (body: Record<string, unknown>): Promise<TaskView> => serverFetch("/api/tasks", { method: "POST", body });
export const taskAction = (id: string, action: "cancel" | "retry" | "start" | "pause" | "resume" | "archive" | "unarchive", body?: unknown): Promise<TaskView> =>
  serverFetch(`/api/tasks/${enc(id)}/${action}`, { method: "POST", body: body ?? {} });
/** Verlauf der Klärung; `undefined`, wenn es keinen gibt oder der Server ihn nicht liefert (älterer Server). */
export async function getClarification(taskId: string): Promise<ClarificationView | undefined> {
  try {
    return (await serverFetch<ClarificationView | null>(`/api/tasks/${enc(taskId)}/clarification`)) ?? undefined;
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) return undefined;
    throw error;
  }
}
export const answerQuestions = (taskId: string, answers: { number: number | null; text: string }[]): Promise<TaskView> =>
  serverFetch(`/api/tasks/${enc(taskId)}/answers`, { method: "POST", body: { answers } });
export const clarificationAction = (taskId: string, action: "proceed" | "abort"): Promise<TaskView> =>
  serverFetch(`/api/tasks/${enc(taskId)}/${action}`, { method: "POST", body: {} });
/** Ergebnis der Sammelaktion je ID (Teilerfolg möglich) */
export interface BulkArchiveResult {
  results: { id: string; ok: boolean; error?: { code: string; message: string } }[];
}
export const bulkArchive = (action: "archive" | "unarchive", ids: string[]): Promise<BulkArchiveResult> =>
  serverFetch(`/api/tasks/${action}`, { method: "POST", body: { ids } });
export const ignoreDependency = (taskId: string, dependencyId: string): Promise<TaskView> =>
  serverFetch(`/api/tasks/${enc(taskId)}/ignore-dependency`, { method: "POST", body: { dependencyId } });
export const approvePlan = (planId: string, body: Record<string, unknown>): Promise<unknown> => serverFetch(`/api/plans/${enc(planId)}/approve`, { method: "POST", body });
export const rejectPlan = (planId: string, body: Record<string, unknown>): Promise<unknown> => serverFetch(`/api/plans/${enc(planId)}/reject`, { method: "POST", body });
export const requestChanges = (taskId: string, comment: string, override?: RunOverrideBody): Promise<{ task: TaskView; prCommented: boolean }> =>
  serverFetch(`/api/tasks/${enc(taskId)}/request-changes`, { method: "POST", body: { comment, ...(override ? { override } : {}) } });
export const setPluginConfig = (name: string, config: Record<string, unknown>): Promise<PluginConfigView> =>
  serverFetch(`/api/plugins/${enc(name)}/config`, { method: "PUT", body: config });

/** Warteschlange: Worker, laufende und wartende Aufgaben mit Grund */
export const getQueue = (): Promise<QueueView> => serverFetch("/api/queue");

export const getSettings = (): Promise<SettingsView> => serverFetch("/api/settings");
/** Teilmenge der Einstellungen ändern; `null` setzt einen Wert zurück. */
export const patchSettings = (body: Record<string, unknown>): Promise<SettingsView> => serverFetch("/api/settings", { method: "PATCH", body });

/** Selbsttest des Sandbox-Netzes bei den Workern anfordern (sie holen die Anforderung mit ihrer nächsten Abfrage, bis 60 s) */
export const requestNetCheck = (): Promise<{ requestedAt: string }> => serverFetch("/api/workers/net-check", { method: "POST", body: {} });

/** Kapazität (gleichzeitige Jobs) eines Workers setzen; `null` setzt zurück. */
export const patchWorkerSettings = (workerId: string, body: { "worker.concurrency": number | null }): Promise<SettingsView> =>
  serverFetch(`/api/workers/${enc(workerId)}/settings`, { method: "PATCH", body });

/** Einstellungen eines Projekts: Registerwerte mit Quelle und Projektfelder (Entscheidung 0021, Baustein A) */
export const getProjectSettings = (id: string): Promise<ProjectSettingsView> => serverFetch(`/api/projects/${enc(id)}/settings`);
/** Verlauf der Änderungen an den Prompts eines Projekts (wer, wann; neueste zuerst) */
/** Mitglieder eines Projekts: alle Benutzer mit globaler, Projekt- und wirksamer Rolle (Entscheidung 0038) */
export const getProjectMembers = (id: string): Promise<{ projectId: string; members: MemberView[] }> => serverFetch(`/api/projects/${enc(id)}/members`);
/** Verlauf der Projektrollen (neueste zuerst) */
export const getProjectMembersHistory = (id: string): Promise<{ projectId: string; entries: MemberHistoryEntry[] }> => serverFetch(`/api/projects/${enc(id)}/members/history`);
export const setProjectMemberRole = (id: string, userId: string, role: ProjectRoleName): Promise<MemberView> =>
  serverFetch(`/api/projects/${enc(id)}/members/${enc(userId)}`, { method: "PUT", body: { role } });
export const removeProjectMember = (id: string, userId: string): Promise<void> => serverFetch(`/api/projects/${enc(id)}/members/${enc(userId)}`, { method: "DELETE" });
/** Hinweis zur Übernahme member → maintainer quittieren (nur admin) */
export const ackRoleMigration = (): Promise<void> => serverFetch("/api/role-migration/ack", { method: "POST", body: {} });
/** Bekannte Wackler eines Projekts (häufigste zuerst) */
export const getLearning = (id: string): Promise<LearningOverview> => serverFetch(`/api/projects/${enc(id)}/learning`);
export const getReviewStats = (id: string): Promise<ReviewStatsOverview> => serverFetch(`/api/projects/${enc(id)}/review-stats`);
export const getFlakyTests = (id: string): Promise<{ projectId: string; entries: FlakyTestEntry[] }> => serverFetch(`/api/projects/${enc(id)}/flaky-tests`);
/** Kosten eines Projekts im Zeitraum (Tage JJJJ-MM-TT, UTC; Entscheidung 0035) */
export const getProjectUsage = (id: string, range: { from?: string; to?: string } = {}): Promise<ProjectUsageView> => {
  const q = new URLSearchParams(Object.entries(range).filter((e): e is [string, string] => e[1] !== undefined));
  return serverFetch(`/api/projects/${enc(id)}/usage${q.size > 0 ? `?${q}` : ""}`);
};
/** Statistik je Stufe der letzten `days` Tage (gleitendes Fenster) */
export const getProjectQuality = (id: string): Promise<ProjectQualityView> => serverFetch(`/api/projects/${enc(id)}/quality`);
export const getProjectStageStats = (id: string, days: number): Promise<StageStatsView> => serverFetch(`/api/projects/${enc(id)}/stage-stats?days=${days}`);
/** Registerwerte (`null` setzt zurück) und Projektfelder in einem Aufruf; der Server schreibt alles oder nichts. */
export const patchProjectSettings = (id: string, body: Record<string, unknown>): Promise<ProjectSettingsView> =>
  serverFetch(`/api/projects/${enc(id)}/settings`, { method: "PATCH", body });

/** Vorschau der Branch-Vorlage (noch nicht gespeichert) mit einem Beispiel-Ticket; die Vorlage wertet der Server aus */
export interface BranchPreview {
  ok: boolean;
  branch?: string;
  error?: string;
  fallbackReason?: string;
}
export const previewBranchTemplate = (id: string, template: string): Promise<BranchPreview> =>
  serverFetch(`/api/projects/${enc(id)}/branch-preview`, { method: "POST", body: { template } });

// ---- Anmeldung und Benutzer (Entscheidung 0017). Anmeldung selbst läuft bewusst ohne Sitzung (`session: null`).
export const getProviders = (): Promise<ProviderInfo[]> => serverFetch("/api/auth/providers", { session: null });
export const startLogin = (provider: string, callbackUrl: string): Promise<StartLoginResult> =>
  serverFetch(`/api/auth/${enc(provider)}/start`, { method: "POST", body: { callbackUrl }, session: null });
/** `forwardedFor`: Adresse des Browsers für den Zähler der Fehlversuche; nur mit `QUINE_TRUST_PROXY=1` (siehe `forwardedForOf`). */
export const completeLogin = (provider: string, input: Record<string, string>, callbackUrl: string, forwardedFor?: string): Promise<SessionResult> =>
  serverFetch(`/api/auth/${enc(provider)}/complete`, { method: "POST", body: { input, callbackUrl }, session: null, ...(forwardedFor === undefined ? {} : { forwardedFor }) });
export const getMe = (): Promise<MeView> => serverFetch("/api/me");
/** Macht die Sitzung beim Server ungültig; das Token kommt aus dem Cookie, `token` nur für den Aufruf nach dem Löschen. */
export const logout = (token: string): Promise<void> => serverFetch("/api/auth/logout", { method: "POST", session: token, redirectOn401: false });
export const listUsers = (): Promise<UserView[]> => serverFetch("/api/users");
export const patchUser = (id: string, body: { role?: UserRoleName; disabled?: boolean }): Promise<UserView> => serverFetch(`/api/users/${enc(id)}`, { method: "PATCH", body });
/** Admin legt einen lokalen Benutzer an (Entscheidung 0023); die Antwort enthält das Einmalpasswort. */
export const createLocalUser = (body: { login: string; displayName?: string; role: UserRoleName }): Promise<OneTimePasswordResult> =>
  serverFetch("/api/users", { method: "POST", body });
export const resetUserPassword = (id: string): Promise<OneTimePasswordResult> => serverFetch(`/api/users/${enc(id)}/password-reset`, { method: "POST" });
export const changePassword = (body: { oldPassword: string; newPassword: string }): Promise<void> => serverFetch("/api/auth/local/password", { method: "POST", body });
export const getUserNames = (): Promise<UserName[]> => serverFetch("/api/users/names");
/** Eine Seite der Aufgabenliste mit Filtern (`status`, `projectId`, `q`, `from`, `to`, `archived`, `sort`, `dir`, `limit`, `offset`); `total` zählt nach dem Filtern. */
export const listTasksPage = (params: Record<string, string>): Promise<{ items: TaskView[]; total: number }> =>
  serverFetch(`/api/tasks?${new URLSearchParams(params).toString()}`);

/** Bewertungen der Prüfer zu einem Plan (`GET /api/plans/:id/reviews`); `undefined`, wenn es keine gibt oder der Server sie nicht liefert. */
export async function getPlanReview(planId: string): Promise<PlanReviewView | undefined> {
  try {
    return (await serverFetch<{ review?: PlanReviewView }>(`/api/plans/${enc(planId)}/reviews`)).review;
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) return undefined;
    throw error;
  }
}

// ---- Persönliche API-Tokens (Entscheidung 0032)
export const listApiTokens = (): Promise<ApiTokenView[]> => serverFetch("/api/api-tokens");
/** Die Antwort enthält das Klartext-Token genau einmal. */
export const createApiToken = (body: { name: string; role: UserRoleName; expiresInDays: number }): Promise<CreatedApiToken> =>
  serverFetch("/api/api-tokens", { method: "POST", body });
export const revokeApiToken = (id: string): Promise<void> => serverFetch(`/api/api-tokens/${enc(id)}`, { method: "DELETE" });

/**
 * Stand von Server und Workern und Hinweis auf neue Version (`GET /api/system/version`, nur admin). Der Aufruf kann beim Server einen
 * Abruf beim SCM auslösen; deshalb nur aufrufen, wenn `can(me, "viewSystem")` gilt. Fehler → `undefined` (dann kein Banner).
 */
export async function getVersionInfo(): Promise<VersionInfo | undefined> {
  try {
    return await serverFetch<VersionInfo>("/api/system/version");
  } catch {
    return undefined;
  }
}

/** Standards der Agenten je Rolle (Entscheidung 0036) */
export const getAgentDefaults = (): Promise<AgentDefaultsView> => serverFetch("/api/agent-defaults");
/** `version`: Stand beim Anzeigen (GET); weicht er ab, antwortet der Server 409 `agents_changed`. Ohne Version wird nicht geprüft. */
export const putAgentDefaults = (defaults: Partial<Record<AgentRoleId, Partial<AgentFields>>>, version?: string): Promise<AgentDefaultsView> =>
  serverFetch("/api/agent-defaults", { method: "PUT", body: { defaults, ...(version ? { version } : {}) } });
/** Agenten eines Projekts mit Vererbung, Skill-Abgleich und Hinweisen */
/** Verlauf eines Agenten (neueste zuerst, höchstens `limit` Einträge) */
export const getAgentHistory = (projectId: string, agentId: string, limit = 50): Promise<{ projectId: string; agentId: string; entries: AgentHistoryEntry[] }> =>
  serverFetch(`/api/projects/${enc(projectId)}/agents/${enc(agentId)}/history?limit=${limit}`);
export const getProjectAgents = (projectId: string): Promise<AgentsView> => serverFetch(`/api/projects/${enc(projectId)}/agents`);
/** Ersetzt die ganze Liste des Projekts (Reihenfolge, Überschreibungen) */
export const putProjectAgents = (projectId: string, agents: ProjectAgentEntry[], version?: string): Promise<AgentsView> =>
  serverFetch(`/api/projects/${enc(projectId)}/agents`, { method: "PUT", body: { agents, ...(version ? { version } : {}) } });
export const addProjectAgent = (projectId: string, body: { agent: ProjectAgentEntry } | { copyFrom: { projectId: string; agentId: string }; id?: string }): Promise<AgentsView> =>
  serverFetch(`/api/projects/${enc(projectId)}/agents`, { method: "POST", body });
export const resetProjectAgent = (projectId: string, agentId: string, fields: AgentField[]): Promise<AgentsView> =>
  serverFetch(`/api/projects/${enc(projectId)}/agents/${enc(agentId)}/reset`, { method: "POST", body: { fields } });
export const deleteProjectAgent = (projectId: string, agentId: string): Promise<AgentsView> =>
  serverFetch(`/api/projects/${enc(projectId)}/agents/${enc(agentId)}`, { method: "DELETE" });

/* ---- Skill-Sammlung (Entscheidung 0036, Baustein D) ---- */

export const listSkills = (): Promise<{ skills: SkillSummary[] }> => serverFetch("/api/skills");
export const getSkill = (name: string): Promise<SkillDetailView> => serverFetch(`/api/skills/${enc(name)}`);
export const getSkillFiles = (name: string, stand: string): Promise<SkillFilesView> => serverFetch(`/api/skills/${enc(name)}/${enc(stand)}/files`);
export const addSkillFromGit = (body: { url: string; ref?: string; subdir?: string }): Promise<{ name: string; stand: string; commit: string; created: boolean; scripts: boolean }> =>
  serverFetch("/api/skills/git", { method: "POST", body });
export const previewSkillUpdate = (name: string): Promise<SkillPreview> => serverFetch(`/api/skills/${enc(name)}/update/preview`, { method: "POST", body: {} });
export const applySkillUpdate = (name: string, body: { token: string; commit: string }): Promise<{ name: string; stand: string; commit: string }> =>
  serverFetch(`/api/skills/${enc(name)}/update/apply`, { method: "POST", body });
export const deleteSkill = (name: string): Promise<void> => serverFetch(`/api/skills/${enc(name)}`, { method: "DELETE" });
export const deleteSkillStand = (name: string, stand: string): Promise<void> => serverFetch(`/api/skills/${enc(name)}/${enc(stand)}`, { method: "DELETE" });
/** Lädt ein Zip hoch (roher Body, `application/zip`); der Strom wird nicht zwischengespeichert */
export async function uploadSkill(body: ReadableStream<Uint8Array>): Promise<{ name: string; stand: string; created: boolean; scripts: boolean }> {
  const res = await serverFetchStream("/api/skills", { method: "POST", body, headers: { "content-type": "application/zip" }, timeoutMs: 60_000, requireSession: true });
  return (await res.json()) as { name: string; stand: string; created: boolean; scripts: boolean };
}

/** Startseite „Cockpit“; mit `projectId` nur dieses Projekt (ohne Zugang antwortet der Server mit 404) */
export const getCockpit = (projectId?: string): Promise<CockpitView> => serverFetch(`/api/cockpit${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`);

/** Globale Pause für das Banner; ein Lesefehler heißt: kein Banner (die Seite darf nie daran scheitern). */
export async function getSystemPause(): Promise<SystemPauseView | undefined> {
  try {
    return await serverFetch<SystemPauseView>("/api/system/pause");
  } catch {
    return undefined;
  }
}
/** Alle Jobs pausieren (nur Admin) */
export const pauseSystem = (): Promise<SystemPauseView> => serverFetch("/api/system/pause", { method: "POST", body: {} });
/** Pause aufheben (nur Admin) */
export const resumeSystem = (): Promise<SystemPauseView> => serverFetch("/api/system/resume", { method: "POST", body: {} });

/** Verlauf der Last der Worker (24 h); bei einem Lesefehler leer */
export async function getWorkerMetrics(): Promise<WorkerMetrics> {
  try {
    return await serverFetch<WorkerMetrics>("/api/workers/metrics");
  } catch {
    return { workers: {} };
  }
}

/* ---- Externe MCP-Server und Geheimnisse (Entscheidung 0037, Baustein B); nur Admins ---- */

export const listMcpServers = (projectId: string): Promise<McpServersView> => serverFetch(`/api/projects/${enc(projectId)}/mcp-servers`);
export const putMcpServer = (projectId: string, server: Record<string, unknown> & { id: string }): Promise<McpServerView> =>
  serverFetch(`/api/projects/${enc(projectId)}/mcp-servers/${enc(server.id)}`, { method: "PUT", body: server });
export const deleteMcpServer = (projectId: string, serverId: string): Promise<void> => serverFetch(`/api/projects/${enc(projectId)}/mcp-servers/${enc(serverId)}`, { method: "DELETE" });
export const adoptMcpTemplate = (projectId: string, body: { templateId: string; id?: string }): Promise<{ server: McpServerView; missingSecrets: string[] }> =>
  serverFetch(`/api/projects/${enc(projectId)}/mcp-servers/from-template`, { method: "POST", body });
export const listMcpTemplates = (): Promise<{ templates: McpServerView[] }> => serverFetch("/api/mcp-templates");
export const putMcpTemplate = (template: Record<string, unknown> & { id: string }): Promise<McpServerView> => serverFetch(`/api/mcp-templates/${enc(template.id)}`, { method: "PUT", body: template });
export const deleteMcpTemplate = (id: string): Promise<void> => serverFetch(`/api/mcp-templates/${enc(id)}`, { method: "DELETE" });
/** Fordert den Testaufruf an; ein Worker holt ihn und meldet die Werkzeugliste */
export const requestMcpTest = (projectId: string, serverId: string): Promise<{ id: string; status: string; requestedAt: string }> =>
  serverFetch(`/api/projects/${enc(projectId)}/mcp-servers/${enc(serverId)}/test`, { method: "POST", body: {} });
export const getMcpTest = (projectId: string, serverId: string): Promise<McpTestView> => serverFetch(`/api/projects/${enc(projectId)}/mcp-servers/${enc(serverId)}/test`);
export const listSecrets = (): Promise<SecretsView> => serverFetch("/api/secrets");
/** Setzt oder ersetzt ein Geheimnis. Der Wert geht nur in diesen Aufruf (aus einer Server-Aktion); die Antwort enthält ihn nie. */
export const putSecret = (scope: string, name: string, value: string): Promise<Omit<SecretMeta, "usedBy">> =>
  serverFetch(`/api/secrets/${enc(scope)}/${enc(name)}`, { method: "PUT", body: { value } });
export const deleteSecret = (scope: string, name: string): Promise<void> => serverFetch(`/api/secrets/${enc(scope)}/${enc(name)}`, { method: "DELETE" });

/** Benachrichtigungsziele eines Projekts (Webhook, ntfy, E-Mail) */
export const getProjectNotifications = (projectId: string): Promise<NotificationsView> => serverFetch(`/api/projects/${enc(projectId)}/notifications`);
export const putProjectNotification = (projectId: string, id: string, body: Record<string, unknown>): Promise<NotificationTargetView> => serverFetch(`/api/projects/${enc(projectId)}/notifications/${enc(id)}`, { method: "PUT", body });
export const deleteProjectNotification = (projectId: string, id: string): Promise<void> => serverFetch(`/api/projects/${enc(projectId)}/notifications/${enc(id)}`, { method: "DELETE" });
export const testProjectNotification = (projectId: string, id: string): Promise<NotificationTestResult> => serverFetch(`/api/projects/${enc(projectId)}/notifications/${enc(id)}/test`, { method: "POST", body: {} });
export const adoptNotificationTemplate = (projectId: string, templateId: string): Promise<{ target: NotificationTargetView; missingSecrets: string[] }> =>
  serverFetch(`/api/projects/${enc(projectId)}/notifications/from-template`, { method: "POST", body: { templateId } });
/** Globale Vorlagen (nur admin) */
export const getNotificationTemplates = (): Promise<{ templates: NotificationTargetView[]; events: string[]; emailConfigured: boolean }> => serverFetch("/api/notification-templates");
export const putNotificationTemplate = (id: string, body: Record<string, unknown>): Promise<NotificationTargetView> => serverFetch(`/api/notification-templates/${enc(id)}`, { method: "PUT", body });
export const deleteNotificationTemplate = (id: string): Promise<void> => serverFetch(`/api/notification-templates/${enc(id)}`, { method: "DELETE" });
/** Namen der Geheimnisse (nur admin; sonst Fehler) */
export const listSecretNames = (): Promise<{ secrets: { scope: string; name: string }[] }> => serverFetch("/api/secrets");

/** Audit-Log (Admin: alles, Maintainer: ihre Projekte); `query` baut `auditQuery` */
export const getAudit = (query: string): Promise<AuditPageView> => serverFetch(`/api/audit${query === "" ? "" : `?${query}`}`);

// ---- Gespeicherte Ansichten von Board und Archiv (je Benutzer, nur mit auth-Plugin)
export const listSavedViews = (scope: SavedViewScope): Promise<SavedView[]> => serverFetch(`/api/views/saved?scope=${scope}`);
export const createSavedView = (body: { name: string; scope: SavedViewScope; query: Record<string, string>; isDefault: boolean }): Promise<SavedView> =>
  serverFetch("/api/views/saved", { method: "POST", body });
export const updateSavedView = (id: string, body: { name?: string; isDefault?: boolean }): Promise<SavedView> => serverFetch(`/api/views/saved/${enc(id)}`, { method: "PATCH", body });
export const deleteSavedView = (id: string): Promise<void> => serverFetch(`/api/views/saved/${enc(id)}`, { method: "DELETE" });

/** Zustand der Ansichten für eine Seite; wirft nie (ein älterer Server oder ein Fehler darf die Seite nicht blockieren). */
export type SavedViewsState = { kind: "ok"; views: SavedView[] } | { kind: "off" } | { kind: "error" };
export async function loadSavedViews(scope: SavedViewScope): Promise<SavedViewsState> {
  try {
    return { kind: "ok", views: await listSavedViews(scope) };
  } catch (error) {
    // 404: kein auth-Plugin (oder älterer Server), 400: nur das UI-Token ohne Benutzer; beides heißt „Funktion aus“.
    if (error instanceof ServerError && (error.status === 404 || error.status === 400)) return { kind: "off" };
    return { kind: "error" };
  }
}

/** Diff, Befunde und CI des PR (Reiter „Änderungen“); `undefined`, wenn der Server die Route nicht kennt (älterer Server). */
export async function getChanges(taskId: string): Promise<ChangesView | undefined> {
  try {
    return await serverFetch<ChangesView>(`/api/tasks/${enc(taskId)}/changes`);
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) return undefined;
    throw error;
  }
}
/** Mergt den PR der Aufgabe in Quine (Recht `pr.merge`); `heads`: die Köpfe je Repo, die die Person gesehen hat. */
export const mergeTask = (taskId: string, heads: Record<string, string>): Promise<{ merged: { repoId: string; number: number; sha: string }[]; task: TaskView }> =>
  serverFetch(`/api/tasks/${enc(taskId)}/merge`, { method: "POST", body: { heads } });

/** Entwurf des Folge-Tickets für offene Review-Befunde; `undefined`, wenn es keinen gibt oder der Server ihn nicht liefert. */
export async function getFollowUp(taskId: string): Promise<FollowUpView | undefined> {
  try {
    return (await serverFetch<FollowUpView | null>(`/api/tasks/${enc(taskId)}/follow-up`)) ?? undefined;
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) return undefined;
    throw error;
  }
}
export const followUpAction = (taskId: string, action: "create" | "dismiss"): Promise<FollowUpView> =>
  serverFetch(`/api/tasks/${enc(taskId)}/follow-up/${action}`, { method: "POST", body: {} });

/** Analyse-Lauf (Entscheidung 0043, Baustein C): Vorschlagsliste, Start von Hand, Bestätigen/Verwerfen */
export const getProposals = (projectId: string): Promise<ProposalsOverview> => serverFetch(`/api/projects/${enc(projectId)}/proposals`);
export const startAnalysis = (projectId: string): Promise<{ requestedAt: string }> => serverFetch(`/api/projects/${enc(projectId)}/analyze`, { method: "POST", body: {} });
export const decideProposal = (projectId: string, proposalId: string, action: "confirm" | "dismiss"): Promise<ProposalView> =>
  serverFetch(`/api/projects/${enc(projectId)}/proposals/${enc(proposalId)}/${action}`, { method: "POST", body: {} });

/** Weitere Repos eines Projekts (Entscheidung 0039); nur Admin */
export const getProjectRepos = (id: string): Promise<ProjectRepos> => serverFetch(`/api/projects/${enc(id)}/repos`);
export const saveProjectRepos = (id: string, repos: ProjectRepo[]): Promise<ProjectRepos> => serverFetch(`/api/projects/${enc(id)}/repos`, { method: "PUT", body: { repos } });
/** Verbindungstest: ohne `repoId` alle Repos des Projekts (rein lesend) */
export const checkProjectRepos = (id: string, repoId?: string): Promise<{ projectId: string; results: RepoCheckResult[] }> =>
  serverFetch(`/api/projects/${enc(id)}/repos/check`, { method: "POST", body: repoId === undefined ? {} : { id: repoId } });
/** Verbindungstest eines Plugins (Gitea, GitLab): nur der Name geht an den Server, nie Adresse oder Token */
export const checkPlugin = (name: string): Promise<PluginCheckResult> => serverFetch(`/api/plugins/${name.split("/").map(encodeURIComponent).join("/")}/check`, { method: "POST", body: {} });

/**
 * Zitierte Nachweise eines Plans (`GET /api/evidence/:id`, Entscheidung 0043 B): je ID der Nachweis, `null` wenn er fehlt (404) oder zu einem
 * anderen Projekt gehört. Ein Fehler beim Laden darf die Seite nicht verhindern (dann `null`).
 */
export async function getPlanEvidence(projectId: string, ids: readonly string[]): Promise<Record<string, EvidenceView | null>> {
  const entries = await Promise.all(
    [...new Set(ids)].slice(0, 50).map(async (id): Promise<[string, EvidenceView | null]> => {
      try {
        const view = await serverFetch<EvidenceView>(`/api/evidence/${enc(id)}`);
        return [id, view.projectId === projectId ? view : null];
      } catch {
        return [id, null];
      }
    }),
  );
  return Object.fromEntries(entries);
}

// ---- Chat (Entscheidung 0042, Baustein F)
export const listChatAccounts = (): Promise<ChatAccountView[]> => serverFetch("/api/chat/accounts");
/** Die Antwort enthält den Einmalcode genau einmal; nie loggen. */
export const issueChatBindCode = (service: string): Promise<ChatBindCode> => serverFetch("/api/chat/bind-code", { method: "POST", body: { service } });
export const unbindChatAccount = (id: string): Promise<void> => serverFetch(`/api/chat/accounts/${enc(id)}`, { method: "DELETE" });
/** Herkunft aus dem Chat; `undefined` ohne Herkunft oder bei einem Server ohne die Route. */
export async function getChatOrigin(taskId: string): Promise<ChatOrigin | undefined> {
  try {
    return (await serverFetch<{ origin: ChatOrigin | null }>(`/api/tasks/${enc(taskId)}/chat`)).origin ?? undefined;
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) return undefined;
    throw error;
  }
}

// ---- Zugangsdaten der Agenten (Entscheidung 0048, Baustein C) ----
const agentSecretPath = (name: string, projectId?: string): string => (projectId === undefined ? `/api/agent-secrets/${enc(name)}` : `/api/projects/${enc(projectId)}/agent-secrets/${enc(name)}`);
export const getAgentSecrets = (projectId?: string): Promise<AgentSecretsView> => serverFetch(projectId === undefined ? "/api/agent-secrets" : `/api/agent-secrets?projectId=${enc(projectId)}`);
/** Setzt oder ersetzt eine Zugangsangabe. Der Wert geht nur in diesen Aufruf (aus einer Server-Aktion); die Antwort enthält ihn nie. */
export const putAgentSecret = (name: string, value: string, projectId?: string): Promise<{ name: string; scope: string; updatedBy: string; updatedAt: string }> =>
  serverFetch(agentSecretPath(name, projectId), { method: "PUT", body: { value } });
export const deleteAgentSecret = (name: string, projectId?: string): Promise<void> => serverFetch(agentSecretPath(name, projectId), { method: "DELETE" });
export const testAgentSecret = (name: string, projectId?: string): Promise<AgentSecretTestView> => serverFetch(`${agentSecretPath(name, projectId)}/test`, { method: "POST", body: {} });

// ---- Automatisierungen (Entscheidung 0047, Baustein C) ----
const automationsPath = (projectId: string): string => `/api/projects/${enc(projectId)}/automations`;
export const getAutomations = (projectId: string): Promise<AutomationsView> => serverFetch(automationsPath(projectId));
export const createAutomation = (projectId: string, body: AutomationInputBody): Promise<AutomationView> => serverFetch(automationsPath(projectId), { method: "POST", body });
export const updateAutomation = (projectId: string, id: string, body: Partial<Omit<AutomationInputBody, "type">>): Promise<AutomationView> =>
  serverFetch(`${automationsPath(projectId)}/${enc(id)}`, { method: "PATCH", body });
export const deleteAutomation = (projectId: string, id: string): Promise<void> => serverFetch(`${automationsPath(projectId)}/${enc(id)}`, { method: "DELETE" });
export const runAutomation = (projectId: string, id: string): Promise<{ requestedAt: string }> => serverFetch(`${automationsPath(projectId)}/${enc(id)}/run`, { method: "POST", body: {} });
export const getAutomationRuns = (projectId: string, id: string): Promise<{ runs: AutomationRunView[] }> => serverFetch(`${automationsPath(projectId)}/${enc(id)}/runs`);
