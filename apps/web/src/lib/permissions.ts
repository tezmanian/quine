import type { UserRole } from "@quine/plugin-sdk";
import { tOr, type TFunction } from "@/i18n/translate";
import type { MeView, UiActionName } from "@/lib/types";

/**
 * Rechte der Oberfläche. Es gibt hier keine eigene Tabelle: Die Antwort von `GET /api/me` (`actions`, `requiredRoles`) kommt aus
 * `ROUTE_ACCESS` des Servers (`apps/server/src/roles.ts`, `UI_ACTIONS`). Fehlt die Antwort oder das Feld, ist nichts erlaubt.
 * Nur Komfort: Der Server prüft jede Anfrage selbst.
 */
export type Action = UiActionName;

/** Bezeichnung einer Rolle in der gewählten Sprache (`role.<rolle>`). */
export const roleLabel = (role: string, t: TFunction): string => tOr(t, `role.${role}`, role);

/** Darf der Benutzer die Aktion? Nur `actions[action] === true` zählt. */
export function can(me: Pick<MeView, "actions"> | undefined, action: Action): boolean {
  return me?.actions?.[action] === true;
}

/** Die Rolle, die für die Aktion mindestens nötig ist (für Hinweise); ohne Angabe „admin“. */
export function requiredRole(me: Pick<MeView, "requiredRoles"> | undefined, action: Action): UserRole {
  return me?.requiredRoles?.[action] ?? "admin";
}
