import Link from "next/link";
import { notFound } from "next/navigation";
import { ProjectScope } from "@/components/current-user";
import { Badge } from "@/components/ui/badge";
import { ProjectTaskFilters } from "@/components/archive-filters";
import { ArchiveSelection } from "@/components/archive-selection";
import { ArchiveTable, PROJECT_COLUMNS, taskStatusText } from "@/components/archive-table";
import { TaskPager } from "@/components/task-pager";
import { Tabs } from "@/components/tabs";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { AnalyzerProposals } from "@/components/analyzer-proposals";
import { FlakyTestsCard } from "@/components/flaky-tests";
import { ChatChannels } from "@/components/chat-channels";
import { ProjectMembers } from "@/components/project-members";
import { ProjectRepos } from "@/components/project-repos";
import { NotificationsBoard } from "@/components/notifications-board";
import { NoPermission } from "@/components/no-permission";
import { ProjectUsage } from "@/components/project-usage";
import { ProjectStageStats } from "@/components/project-stage-stats";
import { ProjectQualityHistory } from "@/components/quality-scorecard";
import { LearningImpactCard } from "@/components/learning-impact";
import { ReviewStatsCard } from "@/components/review-stats";
import { MainRedBanner } from "@/components/auto-merge-hint";
import { WorkerAssignmentHint } from "@/components/worker-assignment-hint";
import { ProjectPause } from "@/components/project-pause";
import { ProjectGeneralFields } from "@/components/project-forms";
import { SettingsForm, type FormSection } from "@/components/settings-form";
import { AgentsBoard, type CopyOption } from "@/components/agents-board";
import { AgentForm } from "@/components/agent-form";
import { AgentSecretsBoard } from "@/components/agent-secrets-board";
import { AutomationsBoard } from "@/components/automations-board";
import { McpServers } from "@/components/mcp-servers";
import { parseChannels } from "@/lib/chat-channels";
import { agentPluginNames, capabilitiesOf, disabledAgentPlugins, withoutLegacyAgentSettings } from "@/lib/agents";
import { AGENT_ROLE_IDS, type AgentRoleId } from "@/lib/types";
import { getAgentSecrets, getAutomationRuns, getAutomations, getFlakyTests, getLearning, getProposals, getReviewStats, getProject, getAgentHistory, getProjectAgents, listMcpServers, listMcpTemplates, listProjects, listSecrets, getProjectSettings, getProjectMembers, getProjectMembersHistory, getProjectRepos, getProjectNotifications, getNotificationTemplates, listSecretNames, getSettings, listPlugins, listTasksPage } from "@/lib/api";
import { isPaused } from "@/lib/pause";
import { pageInfo } from "@/lib/archive";
import { PAGE_SIZE, parseProjectTaskParams, projectApiParams, projectSortHref, projectTasksHref, type ProjectSortKey } from "@/lib/project-tasks";
import { sectionsFor } from "@/lib/settings-form";
import { projectRows, projectSections, ticketSource } from "@/lib/settings-page";
import { ServerError } from "@/lib/server-client";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { automationLabel } from "@/lib/status";

export const dynamic = "force-dynamic";

const TABS = [
  { id: "overview", label: "projects.tabOverview" },
  { id: "settings", label: "projects.tabSettings" },
  { id: "agents", label: "agents.tab" },
  { id: "automations", label: "automations.tab" },
  { id: "notifications", label: "notifications.tab" },
  { id: "members", label: "members.tab" },
  { id: "repos", label: "repos.tab" },
] as const;

/**
 * Seite eines Projekts (Entscheidung 0021, Baustein A): „Übersicht“ (Repo, Ticketsystem, Stufe, Aufgaben) und „Einstellungen“.
 * Die Einstellungen bauen dieselbe Formular-Komponente wie die globale Seite aus dem Register des Servers auf; der Abschnitt
 * „Allgemein“ enthält die Projektfelder aus der Datenbank.
 */
export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { t } = await getT();
  const { id } = await params;
  const query = await searchParams;
  const tab = query.tab === "settings" ? "settings" : query.tab === "agents" ? "agents" : query.tab === "automations" ? "automations" : query.tab === "members" ? "members" : query.tab === "notifications" ? "notifications" : query.tab === "repos" ? "repos" : "overview";
  const { me } = await currentUser();
  // Reiter „Mitglieder“ nur mit dem Recht in diesem Projekt (ein direkter Aufruf ohne Recht zeigt den Hinweis)
  const mayManageMembers = can(me, "manageMembers", id);
  const mayManageRepos = can(me, "manageRepos", id);
  let project;
  let plugins: Awaited<ReturnType<typeof listPlugins>> = [];
  const settings = await getSettings().catch(() => undefined);
  try {
    [project, plugins] = await Promise.all([getProject(id), listPlugins().catch(() => [])]);
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) notFound();
    throw error;
  }

  return (
    <ProjectScope projectId={id}>
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/projects" className="text-sm text-muted-foreground hover:underline">
          {t("projects.title")}
        </Link>
        <h1 className="text-[26px] font-semibold leading-tight" data-testid="project-title">
          {project.name}
        </h1>
        <p className="font-mono text-sm text-muted-foreground" data-testid="project-repo">
          {project.repoUrl}
        </p>
        <p className="text-sm text-muted-foreground" data-testid="project-ticket-source">
          {ticketSource(project, plugins, t)}
        </p>
      </div>
      <MainRedBanner alert={project.autoMergeAlert} />
      <ProjectPause projectId={id} paused={isPaused(settings, id)} />
      <WorkerAssignmentHint assignment={project.workerAssignment} scope="project" />
      <Tabs
        label={t("projects.tabs")}
        testId="project-tabs"
        current={tab}
        items={TABS.filter((tab) => (tab.id !== "members" || mayManageMembers) && (tab.id !== "repos" || mayManageRepos)).map((tab) => ({ id: tab.id, label: t(tab.label), href: tab.id === "overview" ? `/projects/${id}` : `/projects/${id}?tab=${tab.id}` }))}
      />
      {tab === "overview" ? <Overview projectId={id} project={project} query={query} /> : tab === "agents" ? <AgentsTab projectId={id} query={query} plugins={plugins} mayConfigureMcp={can(me, "configureMcp")} mayConfigureSecrets={can(me, "configureAgentSecrets")} /> : tab === "automations" ? <AutomationsTab projectId={id} canConfigure={can(me, "configureAutomations", id)} /> : tab === "members" ? <MembersTab projectId={id} allowed={mayManageMembers} /> : tab === "repos" ? <ReposTab projectId={id} allowed={mayManageRepos} /> : tab === "notifications" ? <NotificationsTab projectId={id} canTemplates={can(me, "manageNotificationTemplates")} /> : <ProjectSettings projectId={id} />}
    </div>
    </ProjectScope>
  );
}

async function Overview({ projectId, project, query }: { projectId: string; project: Awaited<ReturnType<typeof getProject>>; query: Record<string, string | string[] | undefined> }) {
  const { t } = await getT();
  const params = parseProjectTaskParams(query);
  let result: Awaited<ReturnType<typeof listTasksPage>> | undefined;
  let failed = false;
  try {
    result = await listTasksPage(projectApiParams(projectId, params));
  } catch {
    failed = true;
  }
  const flaky = await getFlakyTests(projectId).then((r) => r.entries).catch(() => undefined);
  const learning = await getLearning(projectId).catch(() => undefined);
  const reviewStats = await getReviewStats(projectId).catch(() => undefined);
  const proposals = await getProposals(projectId).catch(() => undefined);
  const info = result ? pageInfo(params.page, result.total, PAGE_SIZE) : undefined;
  const filtered = params.status !== undefined || params.q !== undefined || params.priority !== undefined;
  return (
    <div className="space-y-6" data-testid="project-overview">
      <Card>
        <CardHeader>
          <CardTitle>{t("task.project")}</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">{t("projects.repo")}</dt>
            <dd>
              {project.repoUrl} · {project.scmPlugin}
            </dd>
            <dt className="text-muted-foreground">{t("projects.ticketSystem")}</dt>
            <dd>{project.trackerPlugin ? t("projects.trackerLabel", { plugin: project.trackerPlugin, label: project.intakeLabel }) : t("projects.noTracker")}</dd>
            <dt className="text-muted-foreground">{t("projects.level")}</dt>
            <dd>
              <Badge variant="secondary">{automationLabel(project.automation, t)}</Badge>
            </dd>
            <dt className="text-muted-foreground">{t("projects.parallelRuns")}</dt>
            <dd>{project.maxParallelRuns}</dd>
          </dl>
        </CardContent>
      </Card>
      <Card id="aufgaben" data-testid="project-tasks">
        <CardHeader>
          <CardTitle>{t("projects.tasks")}</CardTitle>
          {result && (
            <CardDescription data-testid="project-task-total">
              {result.total === 0 && !filtered ? t("projects.noTasks") : t("projects.taskCount", { count: result.total })}
            </CardDescription>
          )}
        </CardHeader>
        <CardContent className="space-y-4">
          <ProjectTaskFilters projectId={projectId} params={params} />
          {failed && (
            <p role="alert" className="text-sm text-red-700" data-testid="project-tasks-error">
              {t("projects.table.loadError")}
            </p>
          )}
          {result && info && result.items.length === 0 && (
            <p className="text-muted-foreground" data-testid="project-tasks-empty">
              {result.total > 0 ? (
                <>
                  {t("projects.table.pageEmpty")}
                  <Link href={projectTasksHref(projectId, { ...params, page: info.pages })} className="underline">
                    {t("projects.table.toLast")}
                  </Link>
                </>
              ) : (
                t("projects.table.none")
              )}
            </p>
          )}
          {result && info && result.items.length > 0 && (
            <>
              <ArchiveSelection formId="project-bulk" modes={["archive"]}>
              <ArchiveTable
                tasks={result.items}
                sort={params}
                sortHref={(key) => projectSortHref(projectId, params, key as ProjectSortKey)}
                columns={PROJECT_COLUMNS}
                statusText={taskStatusText}
                truncateTitle
                tableTestId="project-task-table"
                rowTestId="project-task-row"
                selectionFormId="project-bulk"
              />
              </ArchiveSelection>
              <TaskPager info={info} href={(page) => projectTasksHref(projectId, { ...params, page })} testId="project-task" />
            </>
          )}
        </CardContent>
      </Card>
      {proposals && <AnalyzerProposals projectId={projectId} overview={proposals} />}
      <ProjectUsage projectId={projectId} />
      <ProjectStageStats projectId={projectId} />
      <ProjectQualityHistory projectId={projectId} />
      <LearningImpactCard overview={learning} />
      <ReviewStatsCard stats={reviewStats} />
      <FlakyTestsCard entries={flaky} />
    </div>
  );
}

async function ProjectSettings({ projectId }: { projectId: string }) {
  const ctx = await getT();
  const { t } = ctx;
  const [view, global, plugins] = await Promise.all([getProjectSettings(projectId), getSettings(), listPlugins()]);
  const { me } = await currentUser();
  const chatValue = (key: string) => view.settings.find((s) => s.key === key);
  const chatChannels = chatValue("chat.channels");
  const trackerPlugins = plugins.filter((p) => p.extensionPoint === "tracker" && p.status === "loaded").map((p) => p.name);
  const target = { kind: "project" as const, projectId };
  // Modell, Aufwand, Prompt und Skills je Rolle stehen im Reiter „Agenten“ (0036 B); das Register des Servers bleibt unverändert
  const entries = withoutLegacyAgentSettings(view.settings);
  const { others } = projectSections(sectionsFor({ registry: entries, sections: global.sections }, "project", t));
  const sections: FormSection[] = [
    {
      id: "general",
      title: t("projects.general.title"),
      description: t("projects.general.description"),
      rows: projectRows(entries, "general", ctx),
      extra: <ProjectGeneralFields project={view.project} trackerPlugins={trackerPlugins} />,
    },
    ...others.map((section) => ({ id: section.id, title: section.title, description: section.description, rows: projectRows(entries, section.id, ctx, global.workers.map((w) => w.workerId).sort()) })),
  ];
  return (
    <div className="space-y-4" data-testid="project-settings">
      <p className="text-sm text-muted-foreground" data-testid="project-settings-hint">
        {t("projects.general.hint")}
      </p>
      <p className="text-sm text-muted-foreground" data-testid="project-agents-hint">
        {t("agents.legacyHint")}{" "}
        <Link href={`/projects/${projectId}?tab=agents`} className="underline">
          {t("agents.tab")}
        </Link>
      </p>
      <ChatChannels projectId={projectId} channels={parseChannels(typeof chatChannels?.value === "string" ? chatChannels.value : "")} enabled={chatValue("chat.enabled")?.value === true} canEdit={can(me, "manageProjects", projectId)} />
      <SettingsForm sections={sections} target={target} version={view.project} />
    </div>
  );
}

/** Reiter „Mitglieder“ (Entscheidung 0038, Baustein B): Liste und Verlauf vom Server; ohne Recht nur der Hinweis. */
async function MembersTab({ projectId, allowed }: { projectId: string; allowed: boolean }) {
  const { t } = await getT();
  if (!allowed) return <NoPermission action="manageMembers" what={t("members.permissionWhat")} />;
  let members;
  try {
    members = (await getProjectMembers(projectId)).members;
  } catch {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="members-error">
        {t("members.loadError")}
      </p>
    );
  }
  const history = await getProjectMembersHistory(projectId).then((h) => h.entries).catch(() => undefined);
  return <ProjectMembers projectId={projectId} members={members} history={history} />;
}

/** Reiter „Repos“ (Entscheidung 0039, Baustein C): Haupt-Repo und weitere Repos vom Server; ohne Recht nur der Hinweis. */
async function ReposTab({ projectId, allowed }: { projectId: string; allowed: boolean }) {
  const { t } = await getT();
  if (!allowed) return <NoPermission action="manageRepos" what={t("repos.permissionWhat")} />;
  try {
    const [view, project] = await Promise.all([getProjectRepos(projectId), getProject(projectId)]);
    return <ProjectRepos projectId={projectId} main={{ id: view.mainRepoId, repoUrl: project.repoUrl, scmPlugin: project.scmPlugin }} repos={view.repos} limit={view.limit} />;
  } catch {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="repos-error">
        {t("repos.loadError")}
      </p>
    );
  }
}

/** Reiter „Benachrichtigungen“: Ziele des Projekts (lesen ab viewer), Vorlagen zum Übernehmen und die Namen der Geheimnisse (nur für Admins sichtbar) */
async function NotificationsTab({ projectId, canTemplates }: { projectId: string; canTemplates: boolean }) {
  const { t } = await getT();
  let view;
  try {
    view = await getProjectNotifications(projectId);
  } catch {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="notifications-error">
        {t("notifications.loadError")}
      </p>
    );
  }
  const templates = canTemplates ? await getNotificationTemplates().then((r) => r.templates).catch(() => []) : [];
  const secretNames = await listSecretNames()
    .then((r) => r.secrets.filter((s) => s.scope === projectId).map((s) => s.name))
    .catch(() => []);
  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">{t("notifications.title")}</h2>
      <NotificationsBoard projectId={projectId} targets={view.targets} templates={templates} secretNames={secretNames} emailConfigured={view.emailConfigured} limit={view.limit} />
      {canTemplates && (
        <Link href="/admin/notifications" className="text-sm underline" data-testid="notification-templates-link">
          {t("notifications.templates.manage")}
        </Link>
      )}
    </div>
  );
}

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * Reiter „Agenten“ (Entscheidung 0036, Baustein B): ohne `agent` die Rollen-Karten; `?agent=<id>` bearbeitet einen Agenten,
 * `?agent=new&role=<rolle>` legt einen neuen an. Die Felder, die das Plugin nicht kann (`capabilities`), erscheinen nicht.
 */
async function AgentsTab({ projectId, query, plugins, mayConfigureMcp, mayConfigureSecrets }: { projectId: string; query: Record<string, string | string[] | undefined>; plugins: Awaited<ReturnType<typeof listPlugins>>; mayConfigureMcp: boolean; mayConfigureSecrets: boolean }) {
  const { t } = await getT();
  let view;
  try {
    view = await getProjectAgents(projectId);
  } catch {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="agents-error">
        {t("agents.loadError")}
      </p>
    );
  }
  const agentParam = first(query.agent);
  const capabilities: Record<string, ReturnType<typeof capabilitiesOf>> = {};
  const disabled = disabledAgentPlugins(await getSettings().catch(() => undefined));
  const names = agentPluginNames(plugins, [...new Set(Object.values(view.defaults).map((d) => d.plugin).concat(view.agents.map((a) => a.plugin)))], disabled);
  for (const n of names) capabilities[n] = capabilitiesOf(plugins, n);
  if (agentParam !== undefined) {
    const existing = view.agents.find((a) => a.id === agentParam);
    const roleParam = first(query.role);
    const role: AgentRoleId | undefined = existing?.role ?? (agentParam === "new" && roleParam !== undefined && (AGENT_ROLE_IDS as readonly string[]).includes(roleParam) ? (roleParam as AgentRoleId) : undefined);
    if (role && (existing || agentParam === "new")) {
      const defaults = view.defaults[role];
      // Verlauf nur für vorhandene Agenten; Fehler (z. B. fehlendes Recht) zeigt im Formular einen Hinweis statt abzustürzen
      const history = existing ? await getAgentHistory(projectId, existing.id).then((h) => h.entries).catch(() => null) : undefined;
      const otherActive = view.agents.filter((a) => a.role === role && a.id !== existing?.id && a.enabled).length;
      // Zuordnung der MCP-Server: nur Admins (der Server liefert die Liste nur ihnen)
      const mcpServers = mayConfigureMcp ? await listMcpServers(projectId).then((v) => v.servers).catch(() => undefined) : undefined;
      return (
        <div className="space-y-4" data-testid="agent-edit">
          <h2 className="text-lg font-semibold">{existing ? t("agents.editTitle", { name: existing.name }) : t("agents.newTitle", { role: t(`agents.role.${role}.title`) })}</h2>
          <AgentForm
            mode="project"
            projectId={projectId}
            role={role}
            {...(existing ? { agent: existing } : {})}
            defaults={defaults}
            initial={existing ?? defaults}
            pluginNames={names}
            capabilities={capabilities}
            otherActive={otherActive}
            repoSkillNames={view.skillSources.names}
            {...(history === undefined ? {} : { history })}
            version={view.version}
            {...(mcpServers === undefined ? {} : { mcpServers })}
          />
        </div>
      );
    }
  }
  // Kopieren aus einem anderen Projekt: Agenten der übrigen Projekte (höchstens 20 Projekte, Fehler einzelner Projekte werden übergangen)
  const others = (await listProjects().catch(() => [])).filter((p) => p.id !== projectId).slice(0, 20);
  const views = await Promise.all(others.map((p) => getProjectAgents(p.id).then((v) => ({ p, v })).catch(() => undefined)));
  const copyOptions: CopyOption[] = views.flatMap((r) => (r ? r.v.agents.map((a) => ({ projectId: r.p.id, projectName: r.p.name, agentId: a.id, agentName: a.name, role: a.role })) : []));
  return (
    <div className="space-y-6">
      <AgentsBoard projectId={projectId} view={view} copyOptions={copyOptions} />
      <McpSection projectId={projectId} agents={view.agents} admin={mayConfigureMcp} />
      {mayConfigureSecrets && <AgentSecretsSection projectId={projectId} />}
    </div>
  );
}

/** Überschreibung der Zugangsdaten der Agenten für dieses Projekt (Entscheidung 0048); nur Admins, ein Ladefehler zeigt einen Hinweis */
async function AgentSecretsSection({ projectId }: { projectId: string }) {
  const { t } = await getT();
  const view = await getAgentSecrets(projectId).catch(() => undefined);
  if (!view) {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="agent-secrets-error">
        {t("agentSecrets.loadError")}
      </p>
    );
  }
  return <AgentSecretsBoard view={view} projectId={projectId} />;
}

/** Abschnitt „MCP-Server“: Admins voll (Server, Vorlagen, Metadaten der Geheimnisse); andere nur lesend, wenn der Server die Liste herausgibt (Maintainer), sonst ohne Abschnitt; Fehler zeigen Admins einen Hinweis statt der Seite abzustürzen */
async function McpSection({ projectId, agents, admin }: { projectId: string; agents: { id: string; name: string; mcpServers: string[] }[]; admin: boolean }) {
  const { t } = await getT();
  if (!admin) {
    // Kein Recht (Viewer, Member) oder Fehler: Abschnitt ausblenden; keine Aufrufe für Geheimnisse und Vorlagen
    const list = await listMcpServers(projectId).catch(() => undefined);
    if (!list) return null;
    const assignments = Object.fromEntries(list.servers.map((s) => [s.id, agents.filter((a) => (a.mcpServers ?? []).includes(s.id)).map((a) => a.name)]));
    return <McpServers projectId={projectId} servers={list.servers} assignments={assignments} readOnly />;
  }
  try {
    const [list, templates, secrets] = await Promise.all([listMcpServers(projectId), listMcpTemplates().then((r) => r.templates).catch(() => []), listSecrets().catch(() => ({ available: true, secrets: [] }))]);
    const assignments = Object.fromEntries(list.servers.map((s) => [s.id, agents.filter((a) => (a.mcpServers ?? []).includes(s.id)).map((a) => a.name)]));
    return <McpServers projectId={projectId} servers={list.servers} templates={templates} secrets={secrets.secrets} secretsAvailable={secrets.available} assignments={assignments} />;
  } catch {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="mcp-error">
        {t("mcp.loadError")}
      </p>
    );
  }
}

/** Reiter „Automatisierungen“ (Entscheidung 0047, Baustein C): Liste und Läufe vom Server; ein Ladefehler zeigt einen Hinweis, ein Fehler bei den Läufen einer Automatisierung nur eine leere Lauf-Liste */
async function AutomationsTab({ projectId, canConfigure }: { projectId: string; canConfigure: boolean }) {
  const { t } = await getT();
  let view;
  try {
    view = await getAutomations(projectId);
  } catch {
    return (
      <p role="alert" className="text-sm text-red-700" data-testid="automations-error">
        {t("automations.loadError")}
      </p>
    );
  }
  const entries = await Promise.all(view.automations.map(async (a) => [a.id, await getAutomationRuns(projectId, a.id).then((r) => r.runs).catch(() => [])] as const));
  return <AutomationsBoard projectId={projectId} view={view} runs={Object.fromEntries(entries)} canConfigure={canConfigure} />;
}
