import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SettingsNav } from "@/components/settings-nav";
import { SettingsForm } from "@/components/settings-form";
import { getSettings, listProjects } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { SECTIONS, describeOrigin, formatValue, latestReport, timeoutWarning, toDisplay } from "@/lib/settings-form";

export const dynamic = "force-dynamic";

/**
 * Einstellungen der Web-UI (Entscheidung 0019, Baustein B). Die Abschnitte kommen aus `SECTIONS` (lib/settings-form.ts);
 * ein weiterer Abschnitt braucht dort nur einen Eintrag.
 */
export default async function SettingsPage() {
  const [view, projects, { authState, me }] = await Promise.all([getSettings(), listProjects(), currentUser()]);
  const report = latestReport(view.workers);
  const warning = timeoutWarning(view);

  return (
    <div className="space-y-6">
      <SettingsNav current="settings" showUsers={authState === "active" && me !== undefined && can(me.role, "manageUsers")} />
      <h1 className="text-2xl font-semibold">Einstellungen</h1>
      <p className="text-sm text-muted-foreground" data-testid="settings-hint">
        Hier gesetzte Werte haben Vorrang vor der Umgebung und vor <code>worker-plugins.json</code> des Workers. Ein leeres Feld oder „Zurücksetzen“
        nimmt den Wert zurück.
        {report ? ` Letzte Meldung eines Workers: ${new Date(report.reportedAt).toLocaleString("de-DE")}.` : " Bisher hat sich kein Worker gemeldet."}
      </p>
      {SECTIONS.map((section) => (
        <Card key={section.id} data-testid={`settings-${section.id}`}>
          <CardHeader>
            <CardTitle>{section.title}</CardTitle>
            <CardDescription>{section.description}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <SettingsForm
              section={section}
              fields={section.fields.map((field) => {
                const origin = describeOrigin(field, view);
                const ui = view.global[field.key].ui;
                return {
                  ...field,
                  scope: "global" as const,
                  value: ui === null ? "" : toDisplay(field, ui),
                  isSet: ui !== null,
                  origin: origin.text,
                  originKind: origin.kind,
                  warning: field.key === "agent.timeoutMs" ? warning : undefined,
                };
              })}
              projectFields={section.fields
                .filter((f) => f.perProject)
                .flatMap((field) =>
                  projects.map((project) => {
                    const ui = view.projects[project.id]?.["snapshot.intervalMs"] ?? null;
                    const global = view.global[field.key].ui;
                    return {
                      ...field,
                      scope: "project" as const,
                      projectId: project.id,
                      label: `${field.label}: ${project.name}`,
                      value: ui === null ? "" : toDisplay(field, ui),
                      isSet: ui !== null,
                      origin: ui !== null ? `für dieses Projekt gesetzt: ${formatValue(field, ui)}` : `wie global: ${formatValue(field, global ?? view.global[field.key].default)}`,
                      originKind: ui !== null ? ("ui" as const) : ("default" as const),
                      warning: undefined,
                    };
                  }),
                )}
            />
          </CardContent>
        </Card>
      ))}
    </div>
  );
}
