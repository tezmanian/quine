import { TransferImport } from "@/components/transfer-import";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { listProjects } from "@/lib/api";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { canViewAudit } from "@/lib/audit";
import { EXPORT_FIELDS, exportErrorMessage } from "@/lib/transfer";

export const dynamic = "force-dynamic";

const first = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);

/**
 * Import/Export (Entscheidung 0024, Web-UI): nur mit der UI-Aktion `transferData`. Der Export ist ein einfaches Formular (POST an
 * `/api/transfer/export`), der Browser speichert die Datei direkt. Der Import läuft in der Client-Komponente über `/api/transfer/*`.
 */
export default async function TransferPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (!me || !can(me, "transferData")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("transfer.page.title")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {authState === "unknown" ? t("transfer.page.unreachable") : t("transfer.page.forbidden")}
        </Alert>
      </div>
    );
  }
  const [projects, query] = await Promise.all([listProjects(), searchParams]);
  const errorCode = first(query["exportError"]);
  const box = "h-4 w-4 shrink-0";
  return (
    <div className="space-y-6">
      <SettingsNav current="transfer" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer showAgents={can(me, "configureAgents")} showSkills={can(me, "manageSkills")} showSecrets={can(me, "configureMcp")} showAudit={canViewAudit(me)} />
      <h1 className="text-2xl font-semibold">{t("transfer.page.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("transfer.page.intro")}</p>

      <Card data-testid="export-card">
        <CardHeader>
          <CardTitle>{t("transfer.page.exportTitle")}</CardTitle>
          <CardDescription>{t("transfer.page.exportDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          {errorCode !== undefined && (
            <Alert variant="destructive" className="mb-4" data-testid="export-error">
              <span aria-hidden="true">✖ </span>
              <strong>{t("transfer.page.exportFailed")}</strong> {exportErrorMessage(t, errorCode, first(query["secret"]))}
            </Alert>
          )}
          <form method="POST" action="/api/transfer/export" className="space-y-4" data-testid="export-form">
            <fieldset className="space-y-3">
              <legend className="mb-1 text-sm font-medium">{t("transfer.page.projects")}</legend>
              {projects.length === 0 && <p className="text-sm text-muted-foreground">{t("transfer.page.noProjects")}</p>}
              {projects.map((p) => (
                <div key={p.id} className="rounded-md border p-3" data-testid={`export-project-${p.name}`}>
                  <label className="flex items-center gap-2 font-medium">
                    <input type="checkbox" name={EXPORT_FIELDS.project} value={p.id} className={box} />
                    <span>{t("transfer.page.project", { name: p.name })}</span>
                  </label>
                  <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 pl-6 text-sm">
                    <label className="flex items-center gap-2">
                      <input type="checkbox" name={EXPORT_FIELDS.tasks} value={p.id} className={box} />
                      <span>{t("transfer.page.withTasks", { name: p.name })}</span>
                    </label>
                    <label className="flex items-center gap-2">
                      <input type="checkbox" name={EXPORT_FIELDS.events} value={p.id} className={box} />
                      <span>{t("transfer.page.withEvents", { name: p.name })}</span>
                    </label>
                  </div>
                </div>
              ))}
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="mb-1 text-sm font-medium">{t("transfer.page.more")}</legend>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={EXPORT_FIELDS.global} value="on" className={box} />
                <span>{t("transfer.page.global")}</span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={EXPORT_FIELDS.plugins} value="on" className={box} />
                <span>{t("transfer.page.plugins")}</span>
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name={EXPORT_FIELDS.users} value="on" className={box} />
                <span>{t("transfer.page.users")}</span>
              </label>
            </fieldset>
            <p className="text-sm text-muted-foreground">{t("transfer.page.note")}</p>
            <Button type="submit" data-testid="export-submit">
              {t("transfer.page.exportSubmit")}
            </Button>
          </form>
        </CardContent>
      </Card>

      <Card data-testid="import-card">
        <CardHeader>
          <CardTitle>{t("transfer.page.importTitle")}</CardTitle>
          <CardDescription>{t("transfer.page.importDescription")}</CardDescription>
        </CardHeader>
        <CardContent>
          <TransferImport />
        </CardContent>
      </Card>
    </div>
  );
}
