import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { CreateProjectForm, EditProjectForm } from "@/components/project-forms";
import { listPlugins, listProjects } from "@/lib/api";
import { AUTOMATION_LABELS } from "@/lib/status";

export const dynamic = "force-dynamic";

export default async function ProjectsPage() {
  const [projects, plugins] = await Promise.all([listProjects(), listPlugins()]);
  const scmPlugins = plugins.filter((p) => p.extensionPoint === "scm" && p.status === "loaded").map((p) => p.name);

  const trackerPlugins = plugins.filter((p) => p.extensionPoint === "tracker" && p.status === "loaded").map((p) => p.name);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">Projekte</h1>
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-4" data-testid="project-list">
          {projects.length === 0 && <p className="text-muted-foreground">Noch kein Projekt. Rechts eines anlegen.</p>}
          {projects.map((project) => (
            <Card key={project.id}>
              <CardHeader>
                <CardTitle>{project.name}</CardTitle>
                <CardDescription>
                  {project.repoUrl} · {project.scmPlugin}
                  {project.trackerPlugin ? ` · ${project.trackerPlugin}` : ""}
                </CardDescription>
                <div>
                  <Badge variant="secondary">{AUTOMATION_LABELS[project.automation]}</Badge>
                </div>
              </CardHeader>
              <CardContent>
                <EditProjectForm project={project} trackerPlugins={trackerPlugins} />
              </CardContent>
            </Card>
          ))}
        </div>
        <Card>
          <CardHeader>
            <CardTitle>Projekt anlegen</CardTitle>
          </CardHeader>
          <CardContent>
            <CreateProjectForm scmPlugins={scmPlugins} trackerPlugins={trackerPlugins} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
