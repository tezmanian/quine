import type { UserRole } from "@quine/plugin-sdk";

/**
 * Was eine Rolle in der Oberfläche darf (Entscheidung 0017, Tabelle „Rollen“). Nur Komfort: Die UI blendet aus, was die Rolle
 * nicht erlaubt; der Server prüft jede Anfrage selbst (`apps/server/src/roles.ts`) und bleibt maßgeblich. Die Zuordnung hier
 * muss zu dieser Tabelle passen (Test `permissions.test.ts` vergleicht beide).
 */
export type Action =
  | "createTask" // Aufgabe senden (/chat)
  | "decidePlan" // Plan freigeben/ablehnen
  | "cancelTask"
  | "retryTask"
  | "startTask"
  | "requestChanges"
  | "manageProjects" // anlegen/bearbeiten
  | "configurePlugins"
  | "saveSettings"
  | "deletePatch"
  | "manageUsers";

const MIN_ROLE: Record<Action, UserRole> = {
  createTask: "member",
  decidePlan: "member",
  cancelTask: "member",
  retryTask: "member",
  startTask: "member",
  requestChanges: "member",
  manageProjects: "admin",
  configurePlugins: "admin",
  saveSettings: "admin",
  deletePatch: "admin",
  manageUsers: "admin",
};

const RANK: Record<UserRole, number> = { viewer: 0, member: 1, admin: 2 };

export const ROLE_LABEL: Record<UserRole, string> = { viewer: "Betrachter", member: "Mitglied", admin: "Admin" };

/** Darf diese Rolle die Aktion ausführen? Ohne bekannte Rolle (kein auth-Plugin, alles wie bisher) ist alles erlaubt. */
export function can(role: UserRole | undefined, action: Action): boolean {
  return role === undefined || RANK[role] >= RANK[MIN_ROLE[action]];
}

/** Die Rolle, die für die Aktion mindestens nötig ist (für Hinweise). */
export const requiredRole = (action: Action): UserRole => MIN_ROLE[action];
