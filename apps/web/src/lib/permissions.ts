import { tOr, type TFunction } from "@/i18n/translate";
import type { MeView, UiActionName, UserRoleName } from "@/lib/types";

/**
 * Rechte der Oberfläche. Es gibt hier keine eigene Tabelle: Die Antwort von `GET /api/me` (`actions`, `requiredRoles`) kommt aus
 * `ROUTE_ACCESS` des Servers (`apps/server/src/roles.ts`, `UI_ACTIONS`). Fehlt die Antwort oder das Feld, ist nichts erlaubt.
 * Nur Komfort: Der Server prüft jede Anfrage selbst.
 */
export type Action = UiActionName;

/** Bezeichnung einer Rolle in der gewählten Sprache (`role.<rolle>`). */
export const roleLabel = (role: string, t: TFunction): string => tOr(t, `role.${role}`, role);

/** Aktionen, die nie zu einem Projekt gehören (Plugins, Einstellungen, Benutzer, Transfer, System): sie prüfen immer die globalen Rechte. */
export const GLOBAL_ACTIONS: readonly Action[] = [
  "configurePlugins",
  "saveSettings",
  "checkNetwork",
  "pauseSystem",
  "manageUsers",
  "transferData",
  "viewSystem",
  "configureAgentSecrets",
  "configureMcp",
  "manageNotificationTemplates",
];

/**
 * Darf der Benutzer die Aktion? Mit `projectId` zählt `projects[id].actions` (Entscheidung 0038: die Projektrolle überschreibt die globale;
 * fehlt das Projekt in der Antwort, ist nichts erlaubt), ohne die globalen `actions`. Nur `=== true` zählt.
 */
export function can(me: Pick<MeView, "actions" | "projects"> | undefined, action: Action, projectId?: string): boolean {
  if (projectId !== undefined && !GLOBAL_ACTIONS.includes(action)) return me?.projects?.[projectId]?.actions?.[action] === true;
  return me?.actions?.[action] === true;
}

/** Die Rolle, die für die Aktion mindestens nötig ist (für Hinweise); ohne Angabe „admin“. */
export function requiredRole(me: Pick<MeView, "requiredRoles"> | undefined, action: Action): UserRoleName {
  return me?.requiredRoles?.[action] ?? "admin";
}
