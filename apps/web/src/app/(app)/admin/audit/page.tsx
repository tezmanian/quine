import { AuditLog } from "@/components/audit-log";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { getAudit, listProjects } from "@/lib/api";
import { getT } from "@/i18n/server";
import { auditQuery, canViewAudit, parseAuditParams } from "@/lib/audit";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/**
 * Seite „Audit-Log“: wer hat was geändert oder ausgelöst. Admins sehen alles, Maintainer die Einträge ihrer Projekte; für andere ein
 * Hinweis (der Server antwortet ohnehin mit 403). Filter und Cursor stehen in der URL.
 */
export default async function AuditPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (!me || !canViewAudit(me)) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("audit.title")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {authState === "unknown" ? t("audit.unreachable") : t("audit.forbidden")}
        </Alert>
      </div>
    );
  }
  const params = parseAuditParams(await searchParams);
  const projects = await listProjects().catch(() => []);
  let page: Awaited<ReturnType<typeof getAudit>> | undefined;
  try {
    page = await getAudit(auditQuery(params, { withCursor: true, limit: 50 }));
  } catch {
    page = undefined;
  }
  return (
    <div className="space-y-4">
      <SettingsNav current="audit" showUsers={authState === "active" && can(me, "manageUsers")} showTransfer={can(me, "transferData")} showAgents={can(me, "configureAgents")} showSkills={can(me, "manageSkills")} showAudit />
      <h1 className="text-2xl font-semibold">{t("audit.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("audit.intro")}</p>
      <AuditLog params={params} entries={page?.entries ?? []} {...(page?.next ? { next: page.next } : {})} projects={projects} failed={page === undefined} />
    </div>
  );
}
