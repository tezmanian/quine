import { TransferImport } from "@/components/transfer-import";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { listProjects } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { EXPORT_FIELDS, exportErrorMessage } from "@/lib/transfer";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * Import/Export (Entscheidung 0024, Web-UI): nur mit der UI-Aktion `transferData`. Der Export ist ein einfaches Formular (POST an
 * `/api/transfer/export`), der Browser speichert die Datei direkt. Der Import läuft in der Client-Komponente über `/api/transfer/*`.
 */
export default async function TransferPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { authState, me } = await currentUser();
  if (!me || !can(me, "transferData")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">Import/Export</h1>
        <Alert variant="warning" data-testid="forbidden">
          {authState === "unknown" ? "Der Server ist nicht erreichbar." : "Keine Berechtigung: Import und Export sind nur für Admins."}
        </Alert>
      </div>
    );
  }
  const [projects, query] = await Promise.all([listProjects(), searchParams]);
  const errorCode = first(query["exportError"]);
  const box = "h-4 w-4 shrink-0";
  return (
    <div className="space-y-6">
      <SettingsNav current="transfer" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer />
      <h1 className="text-2xl font-semibold">Import/Export</h1>
      <p className="text-sm text-muted-foreground">Projekte, Einstellungen und Verlauf auf eine andere Quine-Instanz umziehen. Secrets sind nie in der Datei.</p>

      <Card data-testid="export-card">
        <CardHeader>
          <CardTitle>Exportieren</CardTitle>
          <CardDescription>Auswählen, was in die Datei soll. Die Datei wird als <code>quine-export-&lt;Datum&gt;.json.gz</code> heruntergeladen.</CardDescription>
        </CardHeader>
        <CardContent>
          {errorCode !== undefined && (
            <Alert variant="destructive" className="mb-4" data-testid="export-error">
              <span aria-hidden="true">✖ </span>
              <strong>Export fehlgeschlagen.</strong> {exportErrorMessage(errorCode, first(query["secret"]))}
            </Alert>
          )}
          <form method="POST" action="/api/transfer/export" className="space-y-4" data-testid="export-form">
            <fieldset className="space-y-3">
              <legend className="mb-1 text-sm font-medium">Projekte</legend>
              {projects.length === 0 && <p className="text-sm text-muted-foreground">Es gibt noch keine Projekte.</p>}
              {projects.map((p) => (
                <div key={p.id} className="rounded-md border p-3" data-testid={`export-project-${p.name}`}>
                  <label className="flex items-center gap-2 font-medium">
                    <input type="checkbox" name={EXPORT_FIELDS.project} value={p.id} className={box} />
                    <span>Projekt {p.name}</span>
                  </label>
                  <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 pl-6 text-sm">
                    <label className="flex items-center gap-2">
                      <input type="checkbox" name={EXPORT_FIELDS.tasks} value={p.id} className={box} />
                      <span>{p.name}: mit Aufgaben</span>
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" name={EXPORT_FIELDS.events} value={p.id} className={box} />
                      <span>{p.name}: mit Lauf-Ereignissen (nur zusammen mit Aufgaben)</span>
                    </label>
                  </div>
                </div>
              ))}
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium">Weitere Bereiche</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={EXPORT_FIELDS.global} value="on" className={box} />
                <span>Globale Einstellungen</span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={EXPORT_FIELDS.plugins} value="on" className={box} />
                <span>Plugin-Konfiguration</span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={EXPORT_FIELDS.users} value="on" className={box} />
                <span>Benutzer und Rollen</span>
              </label>
            </fieldset>
            <p className="text-sm text-muted-foreground">
              Lauf-Ereignisse (das Live-Log der Läufe) können sehr groß werden; ohne sie ist die Datei meist klein. Unterhaken zählen nur bei gewähltem Projekt.
              Der Server prüft die fertige Datei auf bekannte Secrets; bei einem Treffer gibt es keine Datei.
            </p>
            <Button type="submit" data-testid="export-submit">
              Exportieren
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card data-testid="import-card">
        <CardHeader>
          <CardTitle>Importieren</CardTitle>
          <CardDescription>Exportdatei wählen, Vorschau prüfen, je Eintrag entscheiden. Erst „Importieren“ schreibt etwas.</CardDescription>
        </CardHeader>
        <CardContent>
          <TransferImport />
        </CardContent>
      </Card>
    </div>
  );
}
