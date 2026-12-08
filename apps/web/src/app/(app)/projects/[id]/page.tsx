import Link from "next/link";
import { notFound } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ProjectGeneralFields } from "@/components/project-forms";
import { SettingsForm } from "@/components/settings-form";
import { getProject, getProjectSettings, getSettings, listPlugins, listTasks } from "@/lib/api";
import { sectionsFor } from "@/lib/settings-form";
import { projectRows } from "@/lib/settings-page";
import { ServerError } from "@/lib/server-client";
import { AUTOMATION_LABELS, statusLabel } from "@/lib/status";

export const dynamic = "force-dynamic";

const TABS = [
  { id: "overview", label: "Übersicht" },
  { id: "settings", label: "Einstellungen" },
] as const;

/**
 * Seite eines Projekts (Entscheidung 0021, Baustein A): „Übersicht“ (Repo, Ticketsystem, Stufe, Aufgaben) und „Einstellungen“.
 * Die Einstellungen bauen dieselbe Formular-Komponente wie die globale Seite aus dem Register des Servers auf; der Abschnitt
 * „Allgemein“ enthält die Projektfelder aus der Datenbank.
 */
export default async function ProjectPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ tab?: string }> }) {
  const { id } = await params;
  const tab = (await searchParams).tab === "settings" ? "settings" : "overview";
  let project;
  try {
    project = await getProject(id);
  } catch (error) {
    if (error instanceof ServerError && error.status === 404) notFound();
    throw error;
  }

  return (
    <div className="space-y-6">
      <div>
        <Link href="/projects" className="text-sm text-muted-foreground hover:underline">
          Projekte
        </Link>
        <h1 className="text-2xl font-semibold" data-testid="project-title">
          {project.name}
        </h1>
      </div>
      <nav className="flex gap-4 border-b pb-2 text-sm" aria-label="Projekt" data-testid="project-tabs">
        {TABS.map((t) => (
          <Link
            key={t.id}
            href={t.id === "overview" ? `/projects/${id}` : `/projects/${id}?tab=${t.id}`}
            aria-current={tab === t.id ? "page" : undefined}
            className={tab === t.id ? "font-medium" : "text-muted-foreground hover:text-foreground"}
          >
            {t.label}
          </Link>
        ))}
      </nav>
      {tab === "overview" ? <Overview projectId={id} project={project} /> : <ProjectSettings projectId={id} />}
    </div>
  );
}

async function Overview({ projectId, project }: { projectId: string; project: Awaited<ReturnType<typeof getProject>> }) {
  const tasks = (await listTasks()).filter((t) => t.projectId === projectId);
  return (
    <div className="space-y-6" data-testid="project-overview">
      <Card>
        <CardHeader>
          <CardTitle>Projekt</CardTitle>
        </CardHeader>
        <CardContent>
          <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Repo</dt>
            <dd>
              {project.repoUrl} · {project.scmPlugin}
            </dd>
            <dt className="text-muted-foreground">Ticketsystem</dt>
            <dd>{project.trackerPlugin ? `${project.trackerPlugin} (Label „${project.intakeLabel}“)` : "keines"}</dd>
            <dt className="text-muted-foreground">Stufe</dt>
            <dd>
              <Badge variant="secondary">{AUTOMATION_LABELS[project.automation]}</Badge>
            </dd>
            <dt className="text-muted-foreground">Parallele Läufe</dt>
            <dd>{project.maxParallelRuns}</dd>
          </dl>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Aufgaben</CardTitle>
          <CardDescription>{tasks.length === 0 ? "Noch keine Aufgaben in diesem Projekt." : `${tasks.length} Aufgabe${tasks.length === 1 ? "" : "n"}`}</CardDescription>
        </CardHeader>
        {tasks.length > 0 && (
          <CardContent>
            <ul className="divide-y text-sm" data-testid="project-tasks">
              {tasks.map((task) => (
                <li key={task.id} className="flex items-baseline justify-between gap-4 py-2">
                  <Link href={`/tasks/${task.id}`} className="hover:underline">
                    {task.title}
                  </Link>
                  <Badge variant="secondary">{statusLabel(task.status)}</Badge>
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
  const sections = sectionsFor({ registry: view.settings, sections: global.sections }, "project");
  return (
    <div className="space-y-6" data-testid="project-settings">
      <p className="text-sm text-muted-foreground" data-testid="project-settings-hint">
        Hier gesetzte Werte gelten nur für dieses Projekt und haben Vorrang vor den globalen Einstellungen. Ein leeres Feld oder „Zurücksetzen“
        nimmt den Wert zurück.
      </p>
      <Card data-testid="settings-general">
        <CardHeader>
          <CardTitle>Allgemein</CardTitle>
          <CardDescription>Name, Stufe, Ticketsystem und parallele Läufe des Projekts.</CardDescription>
        </CardHeader>
        <CardContent>
          <SettingsForm sectionId="general" fields={[]} target={target}>
            <ProjectGeneralFields project={view.project} trackerPlugins={trackerPlugins} />
          </SettingsForm>
        </CardContent>
      </Card>
      {sections.map((section) => (
        <Card key={section.id} data-testid={`settings-${section.id}`}>
          <CardHeader>
            <CardTitle>{section.title}</CardTitle>
            {section.description !== "" && <CardDescription>{section.description}</CardDescription>}
          </CardHeader>
          <CardContent>
            <SettingsForm sectionId={section.id} fields={projectRows(view.settings, section.id)} target={target} />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
