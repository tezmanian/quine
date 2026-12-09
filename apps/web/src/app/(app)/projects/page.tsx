import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import Link from "next/link";
import { CreateProjectForm } from "@/components/project-forms";
import { listPlugins, listProjects } from "@/lib/api";
import { getT } from "@/i18n/server";
import { automationLabel } from "@/lib/status";

export const dynamic = "force-dynamic";

export default async function ProjectsPage() {
  const { t } = await getT();
  const [projects, plugins] = await Promise.all([listProjects(), listPlugins()]);
  const scmPlugins = plugins.filter((p) => p.extensionPoint === "scm" && p.status === "loaded").map((p) => p.name);

  const trackerPlugins = plugins.filter((p) => p.extensionPoint === "tracker" && p.status === "loaded").map((p) => p.name);

  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-semibold">{t("projects.title")}</h1>
      <div className="grid gap-6 lg:grid-cols-[2fr_1fr]">
        <div className="space-y-4" data-testid="project-list">
          {projects.length === 0 && <p className="text-muted-foreground">{t("projects.none")}</p>}
          {projects.map((project) => (
            <Card key={project.id}>
              <CardHeader>
                <CardTitle>
                  <Link href={`/projects/${project.id}`} className="hover:underline">
                    {project.name}
                  </Link>
                </CardTitle>
                <CardDescription>
                  {project.repoUrl} · {project.scmPlugin}
                  {project.trackerPlugin ? ` · ${project.trackerPlugin}` : ""}
                </CardDescription>
                <div>
                  <Badge variant="secondary">{automationLabel(project.automation, t)}</Badge>
                </div>
              </CardHeader>
              <CardContent>
                <Link href={`/projects/${project.id}`} className="text-sm underline" data-testid={`project-link-${project.name}`}>
                  {t("projects.overviewLink")}
                </Link>
              </CardContent>
            </Card>
          ))}
        </div>
        <Card>
          <CardHeader>
            <CardTitle>{t("projects.create")}</CardTitle>
          </CardHeader>
          <CardContent>
            <CreateProjectForm scmPlugins={scmPlugins} trackerPlugins={trackerPlugins} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
