import type { I18nCtx } from "@/i18n/ctx";
import type { MemberHistoryEntry, MemberView, ProjectRoleName } from "./types";

/** Projektrollen von unten nach oben (wie `PROJECT_ROLES` des Servers: `none` ist die niedrigste). */
export const PROJECT_ROLE_ORDER: readonly ProjectRoleName[] = ["none", "viewer", "member", "maintainer", "admin"];

export const isProjectRoleName = (value: unknown): value is ProjectRoleName => typeof value === "string" && (PROJECT_ROLE_ORDER as readonly string[]).includes(value);

/** Höchste Rolle, die der Akteur vergeben darf: Admin alles, sonst höchstens Maintainer (der Server prüft mit 403 `role_too_high`). */
export const grantCeiling = (actorRole: ProjectRoleName | undefined): ProjectRoleName => (actorRole === "admin" ? "admin" : "maintainer");

/** Rollen zur Auswahl für einen Akteur (ohne den Eintrag „Standard“), von `none` bis zur Obergrenze. */
export function roleOptions(actorRole: ProjectRoleName | undefined): ProjectRoleName[] {
  return PROJECT_ROLE_ORDER.slice(0, PROJECT_ROLE_ORDER.indexOf(grantCeiling(actorRole)) + 1);
}

/** Ein Admin ist überall Admin: Für ihn gibt es keine Projektrolle (der Server lehnt sie mit 409 ab). */
export const isLockedMember = (member: Pick<MemberView, "globalRole">): boolean => member.globalRole === "admin";

/**
 * Darf der Akteur diese Zeile ändern? Nicht bei Admins. Hat das Ziel schon eine höhere Rolle als die Obergrenze (z. B. `admin` als
 * Projektrolle eines Mitglieds), bleibt die Zeile ebenfalls gesperrt: Die Auswahl könnte sie nicht anzeigen und ein Maintainer soll
 * sie nicht herabsetzen.
 */
export function canEditMember(actorRole: ProjectRoleName | undefined, member: Pick<MemberView, "globalRole" | "projectRole">): boolean {
  if (isLockedMember(member)) return false;
  return member.projectRole === null || roleOptions(actorRole).includes(member.projectRole);
}

/** Eine Zeile des Verlaufs: „Name · Zeit: Benutzer: von → nach“. */
export function memberHistoryLine(entry: MemberHistoryEntry, { t, format }: I18nCtx): string {
  const label = (role: ProjectRoleName | null): string => (role === null ? t("members.history.default") : t(`role.${role}`));
  return t("members.history.line", { by: entry.by, at: format.dateTime(entry.at), user: entry.userName, from: label(entry.from), to: label(entry.to) });
}
