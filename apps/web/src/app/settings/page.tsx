import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { SettingsNav } from "@/components/settings-nav";
import { SettingsForm } from "@/components/settings-form";
import { WorkerList } from "@/components/worker-list";
import { getSettings } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { sectionsFor } from "@/lib/settings-form";
import { globalRows, workerRows } from "@/lib/settings-page";

export const dynamic = "force-dynamic";

/**
 * Globale Einstellungen der Web-UI (Entscheidung 0019, Baustein B). Die Abschnitte kommen aus dem Register des Servers
 * (Entscheidung 0021, Baustein A); eine neue Einstellung braucht dort nur einen Eintrag. Werte je Projekt stehen auf der Seite des Projekts.
 */
export default async function SettingsPage() {
  const [view, { authState, me }] = await Promise.all([getSettings(), currentUser()]);

  return (
    <div className="space-y-6">
      <SettingsNav current="settings" showUsers={authState === "active" && me !== undefined && can(me, "manageUsers")} showTransfer={me !== undefined && can(me, "transferData")} />
      <h1 className="text-2xl font-semibold">Einstellungen</h1>
      <p className="text-sm text-muted-foreground" data-testid="settings-hint">
        Hier gesetzte Werte haben Vorrang vor der Umgebung und vor <code>worker-plugins.json</code> des Workers. Ein leeres Feld oder „Zurücksetzen“
        nimmt den Wert zurück.
      </p>
      <p className="text-sm text-muted-foreground" data-testid="settings-projects-hint">
        Werte je Projekt: auf der Seite des Projekts.
      </p>
      {sectionsFor(view, "global").map((section) => (
        <Card key={section.id} data-testid={`settings-${section.id}`}>
          <CardHeader>
            <CardTitle>{section.title}</CardTitle>
            {section.description !== "" && <CardDescription>{section.description}</CardDescription>}
          </CardHeader>
          <CardContent className="space-y-6">
            <SettingsForm sectionId={section.id} fields={globalRows(view, section.id)} target={{ kind: "global" }} />
          </CardContent>
        </Card>
      ))}
      <Card data-testid="settings-workers">
        <CardHeader>
          <CardTitle>Worker</CardTitle>
          <CardDescription>
            Alle gemeldeten Worker mit ihren wirksamen Werten. Ein Worker, der länger als 5 Minuten nichts gemeldet hat, gilt als nicht erreichbar. Laufende Jobs
            meldet der Worker selbst und sind nur so aktuell wie seine letzte Meldung.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <WorkerList rows={workerRows(view)} />
        </CardContent>
      </Card>
    </div>
  );
}
