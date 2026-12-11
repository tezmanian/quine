import type { AuthStore, Logger, UserRole } from "@quine/plugin-sdk";
import type { ProjectRoles, RoleMigration } from "./project-roles.js";

/**
 * Einmalige Übernahme (Entscheidung 0038, Abschnitt 6): Bisher durften Mitglieder Pläne freigeben und mergen. Damit niemand ein
 * Recht verliert, werden beim ersten Start mit dieser Version alle vorhandenen globalen `member` zu `maintainer`. `admin` und
 * `viewer` bleiben. Der Merker (`migration` in `project-roles.json`) wird erst nach dem Umstellen geschrieben: Läuft der Server
 * dazwischen aus, holt der nächste Start es nach (vor dem ersten Request, es gibt dann keine neuen Benutzer). Danach ändert kein
 * Start mehr etwas; neue und importierte `member` bleiben `member`. Admins sehen den Hinweis (`roleMigrationNotice` in
 * `GET /api/me`), bis sie ihn quittieren.
 *
 * Schutz gegen verlorenen Merker (Datei fehlt, neuer Datenordner): erfasst werden nur `member`, die vor dem Stichtag
 * `MIGRATION_CUTOFF` angelegt wurden; neue Benutzer werden so nie hochgestuft. Bekannte Grenze: Ein vor dem Stichtag angelegter,
 * von Hand auf `member` zurückgestufter Benutzer wird bei verlorenem Merker erneut hochgestuft. Die hochgestuften Benutzer stehen
 * im Log und als `userIds` im Merker. Der Merker bleibt in `project-roles.json` (siehe inbox/2026-12-11-rollen-merker.md).
 */
// ACHTUNG: Platzhalter. Vor dem Merge auf den echten Release-Zeitpunkt setzen (offen, siehe inbox/2026-12-11-rollen-merker.md).
export const MIGRATION_CUTOFF = "2026-12-12T00:00:00.000Z";

export async function migrateMemberRoles(deps: { store: AuthStore; roles: ProjectRoles; now: () => Date; log: Logger; cutoff?: string }): Promise<RoleMigration | undefined> {
  if (deps.roles.migration() !== undefined) return undefined;
  const cutoff = new Date(deps.cutoff ?? MIGRATION_CUTOFF).getTime();
  const members = (await deps.store.users.list({ role: "member" })).filter((u) => new Date(u.createdAt).getTime() < cutoff);
  for (const user of members) {
    // `maintainer` ist nur ein Server-Typ (inbox/2026-12-11-rollen-sdk.md)
    await deps.store.users.update(user.id, { role: "maintainer" as UserRole });
    deps.log.info("Rollen übernommen: Benutzer ist jetzt Maintainer (Entscheidung 0038)", { userId: user.id, name: user.displayName });
  }
  const migration: RoleMigration = { at: deps.now().toISOString(), users: members.length, notice: members.length > 0, userIds: members.map((u) => u.id) };
  await deps.roles.setMigration(migration);
  return migration;
}

/** Quittiert den Hinweis zur Übernahme. */
export async function acknowledgeRoleMigration(roles: ProjectRoles): Promise<void> {
  const current = roles.migration();
  if (current === undefined || !current.notice) return;
  await roles.setMigration({ ...current, notice: false });
}
