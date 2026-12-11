import type { AuthStore, Logger, UserRole } from "@quine/plugin-sdk";
import type { ProjectRoles, RoleMigration } from "./project-roles.js";

/**
 * Einmalige Übernahme (Entscheidung 0038, Abschnitt 6): Bisher durften Mitglieder Pläne freigeben und mergen. Damit niemand ein
 * Recht verliert, werden beim ersten Start mit dieser Version alle vorhandenen globalen `member` zu `maintainer`. `admin` und
 * `viewer` bleiben. Der Merker (`migration` in `project-roles.json`) wird erst nach dem Umstellen geschrieben: Läuft der Server
 * dazwischen aus, holt der nächste Start es nach (vor dem ersten Request, es gibt dann keine neuen Benutzer). Danach ändert kein
 * Start mehr etwas; neue und importierte `member` bleiben `member`. Admins sehen den Hinweis (`roleMigrationNotice` in
 * `GET /api/me`), bis sie ihn quittieren.
 */
export async function migrateMemberRoles(deps: { store: AuthStore; roles: ProjectRoles; now: () => Date; log: Logger }): Promise<RoleMigration | undefined> {
  if (deps.roles.migration() !== undefined) return undefined;
  const members = await deps.store.users.list({ role: "member" });
  for (const user of members) {
    // `maintainer` ist nur ein Server-Typ (inbox/2026-12-11-rollen-sdk.md)
    await deps.store.users.update(user.id, { role: "maintainer" as UserRole });
  }
  const migration: RoleMigration = { at: deps.now().toISOString(), users: members.length, notice: members.length > 0 };
  await deps.roles.setMigration(migration);
  if (members.length > 0) deps.log.info("Rollen übernommen: Mitglieder sind jetzt Maintainer (Entscheidung 0038)", { users: members.length });
  return migration;
}

/** Quittiert den Hinweis zur Übernahme. */
export async function acknowledgeRoleMigration(roles: ProjectRoles): Promise<void> {
  const current = roles.migration();
  if (current === undefined || !current.notice) return;
  await roles.setMigration({ ...current, notice: false });
}
