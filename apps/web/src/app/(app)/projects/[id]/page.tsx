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
import { FlakyTestsCard } from "@/components/flaky-tests";
import { ProjectMembers } from "@/components/project-members";
import { NoPermission } from "@/components/no-permission";
import { ProjectUsage } from "@/components/project-usage";
import { LearningImpactCard } from "@/components/learning-impact";
import { MainRedBanner } from "@/components/auto-merge-hint";
import { WorkerAssignmentHint } from "@/components/worker-assignment-hint";
import { ProjectPause } from "@/components/project-pause";
import { ProjectGeneralFields } from "@/components/project-forms";
import { SettingsForm, type FormSection } from "@/components/settings-form";
import { AgentsBoard, type CopyOption } from "@/components/agents-board";
import { AgentForm } from "@/components/agent-form";
import { agentPluginNames, capabilitiesOf, withoutLegacyAgentSettings } from "@/lib/agents";
import { AGENT_ROLE_IDS, type AgentRoleId } from "@/lib/types";
import { getFlakyTests, getLearning, getProject, getProjectAgents, listProjects, getProjectSettings, getProjectSettingsHistory, getProjectMembers, getProjectMembersHistory, getSettings, listPlugins, listTasksPage } from "@/lib/api";
import { isPaused } from "@/lib/pause";
import { pageInfo } from "@/lib/archive";
import { PAGE_SIZE, parseProjectTaskParams, projectApiParams, projectSortHref, projectTasksHref, type ProjectSortKey } from "@/lib/project-tasks";
import { historyLine, historyOfRole, repoPromptLink, repoPromptPath, roleOfKey, type PromptRole } from "@/lib/prompts";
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
  { id: "members", label: "members.tab" },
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
  const tab = query.tab === "settings" ? "settings" : query.tab === "agents" ? "agents" : query.tab === "members" ? "members" : "overview";
  const { me } = await currentUser();
  // Reiter „Mitglieder“ nur mit dem Recht in diesem Projekt (ein direkter Aufruf ohne Recht zeigt den Hinweis)
  const mayManageMembers = can(me, "manageMembers", id);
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
        items={TABS.filter((tab) => tab.id !== "members" || mayManageMembers).map((tab) => ({ id: tab.id, label: t(tab.label), href: tab.id === "overview" ? `/projects/${id}` : `/projects/${id}?tab=${tab.id}` }))}
      />
      {tab === "overview" ? <Overview projectId={id} project={project} query={query} /> : tab === "agents" ? <AgentsTab projectId={id} query={query} plugins={plugins} /> : tab === "members" ? <MembersTab projectId={id} allowed={mayManageMembers} /> : <ProjectSettings projectId={id} repoUrl={project.repoUrl} />}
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
      <ProjectUsage projectId={projectId} />
      <LearningImpactCard overview={learning} />
      <FlakyTestsCard entries={flaky} />
    </div>
  );
}

/** Rahmen (nur lesend), Repo-Teil (Pfad mit Link) und Verlauf zu einem Prompt (Entscheidung 0029, Baustein A) */
function PromptInfo({ role, repoUrl, history, ctx }: { role: PromptRole; repoUrl: string; history: Parameters<typeof historyOfRole>[0]; ctx: Awaited<ReturnType<typeof getT>> }) {
  const { t } = ctx;
  const link = repoPromptLink(repoUrl, role);
  const path = repoPromptPath(role);
  const entries = historyOfRole(history, role);
  return (
    <div className="space-y-2 pt-2 text-xs" data-testid={`prompt-info-${role}`}>
      <div>
        <p className="font-semibold">{t("prompts.frame.title")}</p>
        <p className="whitespace-pre-line rounded-md bg-muted p-2 text-muted-foreground" data-testid={`prompt-frame-${role}`}>
          {t(`prompts.frame.${role}`)}
        </p>
      </div>
      <div>
        <p className="font-semibold">{t("prompts.repo.title")}</p>
        <p className="text-muted-foreground" data-testid={`prompt-repo-${role}`}>
          {link ? (
            <a href={link} target="_blank" rel="noreferrer" className="font-mono underline">
              {path}
            </a>
          ) : (
            <span className="font-mono">{path}</span>
          )}{" "}
          {t("prompts.repo.hint")}
        </p>
      </div>
      {entries.length > 0 && (
        <ul className="list-disc pl-4 text-muted-foreground" data-testid={`prompt-history-${role}`}>
          {entries.map((e) => (
            <li key={`${e.at}-${e.key}`}>{historyLine(e, ctx)}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

async function ProjectSettings({ projectId, repoUrl }: { projectId: string; repoUrl: string }) {
  const ctx = await getT();
  const { t } = ctx;
  const [view, global, plugins, history] = await Promise.all([getProjectSettings(projectId), getSettings(), listPlugins(), getProjectSettingsHistory(projectId).then((h) => h.entries).catch(() => [])]);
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
    ...others.map((section) => ({ id: section.id, title: section.title, description: section.description, rows: projectRows(entries, section.id, ctx, global.workers.map((w) => w.workerId).sort()).map((row) => {
        const role = roleOfKey(row.key);
        return role ? { ...row, below: <PromptInfo role={role} repoUrl={repoUrl} history={history} ctx={ctx} /> } : row;
      }) })),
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

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * Reiter „Agenten“ (Entscheidung 0036, Baustein B): ohne `agent` die Rollen-Karten; `?agent=<id>` bearbeitet einen Agenten,
 * `?agent=new&role=<rolle>` legt einen neuen an. Die Felder, die das Plugin nicht kann (`capabilities`), erscheinen nicht.
 */
async function AgentsTab({ projectId, query, plugins }: { projectId: string; query: Record<string, string | string[] | undefined>; plugins: Awaited<ReturnType<typeof listPlugins>> }) {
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
  const names = agentPluginNames(plugins, [...new Set(Object.values(view.defaults).map((d) => d.plugin).concat(view.agents.map((a) => a.plugin)))]);
  for (const n of names) capabilities[n] = capabilitiesOf(plugins, n);
  if (agentParam !== undefined) {
    const existing = view.agents.find((a) => a.id === agentParam);
    const roleParam = first(query.role);
    const role: AgentRoleId | undefined = existing?.role ?? (agentParam === "new" && roleParam !== undefined && (AGENT_ROLE_IDS as readonly string[]).includes(roleParam) ? (roleParam as AgentRoleId) : undefined);
    if (role && (existing || agentParam === "new")) {
      const defaults = view.defaults[role];
      const otherActive = view.agents.filter((a) => a.role === role && a.id !== existing?.id && a.enabled).length;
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
            version={view.version}
          />
        </div>
      );
    }
  }
  // Kopieren aus einem anderen Projekt: Agenten der übrigen Projekte (höchstens 20 Projekte, Fehler einzelner Projekte werden übergangen)
  const others = (await listProjects().catch(() => [])).filter((p) => p.id !== projectId).slice(0, 20);
  const views = await Promise.all(others.map((p) => getProjectAgents(p.id).then((v) => ({ p, v })).catch(() => undefined)));
  const copyOptions: CopyOption[] = views.flatMap((r) => (r ? r.v.agents.map((a) => ({ projectId: r.p.id, projectName: r.p.name, agentId: a.id, agentName: a.name, role: a.role })) : []));
  return <AgentsBoard projectId={projectId} view={view} copyOptions={copyOptions} />;
}
