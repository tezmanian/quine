import { UserRow } from "@/components/admin-users";
import { SettingsNav } from "@/components/settings-nav";
import { Alert } from "@/components/ui/alert";
import { CreateUserForm } from "@/components/create-user-form";
import { getProviders, listUsers } from "@/lib/api";
import { currentUser } from "@/lib/current";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** Benutzerverwaltung (Entscheidung 0017, Abschnitt 4): nur Admins; für andere ein Hinweis (der Server antwortet ohnehin mit 403). */
export default async function UsersPage() {
  const { authState, me } = await currentUser();
  if (authState === "inactive") {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">Benutzer</h1>
        <Alert data-testid="no-auth-plugin">Es ist kein auth-Plugin aktiv: Es gibt keine Benutzer, alle Zugriffe laufen als Betreiber.</Alert>
      </div>
    );
  }
  if (!me || !can(me, "manageUsers")) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-semibold">Benutzer</h1>
        <Alert variant="warning" data-testid="forbidden">
          Keine Berechtigung: Die Benutzerverwaltung ist nur für Admins.
        </Alert>
      </div>
    );
  }
  const users = await listUsers();
  // „Benutzer anlegen“ gibt es nur, wenn ein Formular-Anbieter (auth-local) aktiv ist.
  const hasLocal = (await getProviders().catch(() => [])).some((p) => p.id === "local" && p.kind === "form");
  return (
    <div className="space-y-4">
      <SettingsNav current="users" showUsers showTransfer={can(me, "transferData")} />
      <h1 className="text-2xl font-semibold">Benutzer</h1>
      <p className="text-sm text-muted-foreground">
        Neue Benutzer legt die Anmeldung an (Freigabe über <code>allowedUsers</code>/<code>allowedGroups</code> des auth-Plugins). Der letzte aktive Admin lässt sich weder herabstufen noch sperren.
      </p>
      {hasLocal && <CreateUserForm />}
      <table className="w-full text-left" data-testid="user-table">
        <thead>
          <tr className="border-b text-sm text-muted-foreground">
            <th className="py-2 pr-3 font-medium">Name</th>
            <th className="py-2 pr-3 font-medium">Anmeldungen</th>
            <th className="py-2 pr-3 font-medium">Rolle</th>
            <th className="py-2 pr-3 font-medium">Status</th>
            <th className="py-2 pr-3 font-medium">Letzte Anmeldung</th>
            <th className="py-2 font-medium">Aktion</th>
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
