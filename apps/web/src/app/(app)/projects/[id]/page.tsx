import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Tabs } from "@/components/tabs";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ProjectPause } from "@/components/project-pause";
import { ProjectGeneralFields } from "@/components/project-forms";
import { SettingsForm, type FormSection } from "@/components/settings-form";
import { getProject, getProjectSettings, getSettings, listPlugins, listTasks } from "@/lib/api";
import { isPaused } from "@/lib/pause";
import { sectionsFor } from "@/lib/settings-form";
import { projectRows, projectSections, ticketSource } from "@/lib/settings-page";
import { ServerError } from "@/lib/server-client";
import { getT } from "@/i18n/server";
import { automationLabel, statusLabel } from "@/lib/status";

export const dynamic = "force-dynamic";

const TABS = [
  { id: "overview", label: "projects.tabOverview" },
  { id: "settings", label: "projects.tabSettings" },
] as const;

/**
 * Seite eines Projekts (Entscheidung 0021, Baustein A): „Übersicht“ (Repo, Ticketsystem, Stufe, Aufgaben) und „Einstellungen“.
 * Die Einstellungen bauen dieselbe Formular-Komponente wie die globale Seite aus dem Register des Servers auf; der Abschnitt
 * „Allgemein“ enthält die Projektfelder aus der Datenbank.
 */
export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { t } = await getT();
  const { id } = await params;
  const tab = (await searchParams).tab === "settings" ? "settings" : "overview";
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
          {ticketSource(project, plugins)}
        </p>
      </div>
      <ProjectPause projectId={id} paused={isPaused(settings, id)} />
      <Tabs
        label={t("projects.tabs")}
        testId="project-tabs"
        current={tab}
        items={TABS.map((tab) => ({ id: tab.id, label: t(tab.label), href: tab.id === "overview" ? `/projects/${id}` : `/projects/${id}?tab=${tab.id}` }))}
      />
      {tab === "overview" ? <Overview projectId={id} project={project} /> : <ProjectSettings projectId={id} />}
    </div>
  );
}

async function Overview({ projectId, project }: { projectId: string; project: Awaited<ReturnType<typeof getProject>> }) {
  const { t } = await getT();
  const tasks = (await listTasks()).filter((x) => x.projectId === projectId);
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
      <Card>
        <CardHeader>
          <CardTitle>{t("projects.tasks")}</CardTitle>
          <CardDescription>{tasks.length === 0 ? t("projects.noTasks") : t("projects.taskCount", { count: tasks.length })}</CardDescription>
        </CardHeader>
        {tasks.length > 0 && (
          <CardContent>
            <ul className="divide-y text-sm" data-testid="project-tasks">
              {tasks.map((task) => (
                <li key={task.id} className="flex items-baseline justify-between gap-4 py-2">
                  <Link href={`/tasks/${task.id}`} className="hover:underline">
                    {task.title}
                  </Link>
                  <Badge variant="secondary">{statusLabel(task.status, t)}</Badge>
                </li>
              ))}
            </ul>
          </CardContent>
        )}
      </Card>
    </div>
  );
}

async function ProjectSettings({ projectId }: { projectId: string }) {
  const [view, global, plugins] = await Promise.all([getProjectSettings(projectId), getSettings(), listPlugins()]);
  const trackerPlugins = plugins.filter((p) => p.extensionPoint === "tracker" && p.status === "loaded").map((p) => p.name);
  const target = { kind: "project" as const, projectId };
  const { others } = projectSections(sectionsFor({ registry: view.settings, sections: global.sections }, "project"));
  const sections: FormSection[] = [
    {
      id: "general",
      title: "Allgemein",
      description: "Name, Stufe, Ticketsystem und parallele Läufe des Projekts.",
      rows: projectRows(view.settings, "general"),
      extra: <ProjectGeneralFields project={view.project} trackerPlugins={trackerPlugins} />,
    },
    ...others.map((section) => ({ id: section.id, title: section.title, description: section.description, rows: projectRows(view.settings, section.id) })),
  ];
  return (
    <div className="space-y-4" data-testid="project-settings">
      <p className="text-sm text-muted-foreground" data-testid="project-settings-hint">
        Hier gesetzte Werte gelten nur für dieses Projekt und haben Vorrang vor den globalen Einstellungen. „Zurücksetzen“ nimmt den Wert zurück.
      </p>
      <SettingsForm sections={sections} target={target} />
    </div>
  );
}
