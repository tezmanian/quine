import { UserRow } from "@/components/admin-users";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { CreateUserForm } from "@/components/create-user-form";
import { getProviders, listUsers } from "@/lib/api";
import { getT } from "@/i18n/server";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";
import { canViewAudit } from "@/lib/audit";

export const dynamic = "force-dynamic";

/** Benutzerverwaltung (Entscheidung 0017, Abschnitt 4): nur Admins; für andere ein Hinweis (der Server antwortet ohnehin mit 403). */
export default async function UsersPage() {
  const { t } = await getT();
  const { authState, me } = await currentUser();
  if (authState === "inactive") {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("admin.users.title")}</h1>
        <Alert data-testid="no-auth-plugin">{t("admin.users.noAuthPlugin")}</Alert>
      </div>
    );
  }
  if (!me || !can(me, "manageUsers")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">{t("admin.users.title")}</h1>
        <Alert variant="warning" data-testid="forbidden">
          {t("admin.users.forbidden")}
        </Alert>
      </div>
    );
  }
  const users = await listUsers();
  // „Benutzer anlegen“ gibt es nur, wenn ein Formular-Anbieter (auth-local) aktiv ist.
  const hasLocal = (await getProviders().catch(() => [])).some((p) => p.id === "local" && p.kind === "form");
  return (
    <div className="space-y-4">
      <SettingsNav current="users" showUsers showTransfer={can(me, "transferData")} showAgents={can(me, "configureAgents")} showSkills={can(me, "manageSkills")} showSecrets={can(me, "configureMcp")} showAudit={canViewAudit(me)} />
      <h1 className="text-2xl font-semibold">{t("admin.users.title")}</h1>
      <p className="text-sm text-muted-foreground">{t("admin.users.intro")}</p>
      {hasLocal && <CreateUserForm />}
      <table className="w-full text-left" data-testid="user-table">
        <thead>
          <tr className="border-b text-sm text-muted-foreground">
            <th className="py-2 pr-3 font-medium">{t("admin.users.colName")}</th>
            <th className="py-2 pr-3 font-medium">{t("admin.users.colLogins")}</th>
            <th className="py-2 pr-3 font-medium">{t("admin.users.colRole")}</th>
            <th className="py-2 pr-3 font-medium">{t("admin.users.colStatus")}</th>
            <th className="py-2 pr-3 font-medium">{t("admin.users.colLastLogin")}</th>
            <th className="py-2 font-medium">{t("admin.users.colAction")}</th>
          </tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <UserRow key={u.id} user={u} own={u.id === me.id} />
          ))}
        </tbody>
      </table>
    </div>
  );
}
