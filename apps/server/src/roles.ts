import type { UserRole } from "@quine/plugin-sdk";

/**
 * Rollen und Rechte (Entscheidung 0017, Tabelle „Rollen“). Eine Quelle der Wahrheit: Jede Route unter `/api` steht hier.
 *
 * - `public`: ohne Sitzung erreichbar (nur das UI-Token ist nötig): Anmeldung.
 * - `viewer` / `member` / `admin`: mindestens diese Rolle.
 *
 * Eine Route, die hier fehlt, verlangt `admin` (nicht „offen“); der Test `roles.test.ts` lässt aber jede fehlende
 * Zuordnung scheitern.
 */
export type Access = "public" | UserRole;

const RANK: Record<UserRole, number> = { viewer: 0, member: 1, admin: 2 };

/** Schlüssel: `METHODE /api/pfad` genau wie bei Hono registriert (`:name` = ein Pfadteil, `*` = beliebig viele). */
export const ROUTE_ACCESS: Readonly<Record<string, Access>> = {
  // Anmeldung
  "GET /api/auth/providers": "public",
  "POST /api/auth/:provider/start": "public",
  "POST /api/auth/:provider/complete": "public",
  "POST /api/auth/logout": "viewer",
  "GET /api/me": "viewer",
  "POST /api/events-ticket": "viewer",
  // Benutzer verwalten
  "GET /api/users": "admin",
  "GET /api/users/names": "viewer",
  "PATCH /api/users/:id": "admin",
  // Ansehen
  "GET /api/projects": "viewer",
  "GET /api/projects/:id": "viewer",
  "GET /api/tasks": "viewer",
  "GET /api/tasks/:id": "viewer",
  "GET /api/tasks/:id/plans": "viewer",
  "GET /api/tasks/:id/runs": "viewer",
  "GET /api/plans": "viewer",
  "GET /api/plans/:id": "viewer",
  "GET /api/runs": "viewer",
  "GET /api/runs/:id": "viewer",
  "GET /api/runs/:id/events": "viewer",
  "GET /api/runs/:id/patch": "viewer",
  "GET /api/settings": "viewer",
  "GET /api/projects/:id/settings": "viewer",
  "GET /api/plugins": "viewer",
  "GET /api/plugins/*": "viewer",
  // Aufgaben anlegen, kommentieren, abbrechen, wiederholen, Pläne entscheiden
  "POST /api/tasks": "member",
  "POST /api/tasks/:id/cancel": "member",
  "POST /api/tasks/:id/retry": "member",
  "POST /api/tasks/:id/request-changes": "member",
  "POST /api/tasks/:id/start": "member",
  "POST /api/plans/:id/approve": "member",
  "POST /api/plans/:id/reject": "member",
  // Projekte, Einstellungen, Plugin-Konfiguration, Patch löschen
  "POST /api/projects": "admin",
  "PATCH /api/projects/:id": "admin",
  "PATCH /api/settings": "admin",
  "PATCH /api/projects/:id/settings": "admin",
  "PUT /api/plugins/*": "admin",
  "DELETE /api/runs/:id/patch": "admin",
};

const compiled = Object.entries(ROUTE_ACCESS).map(([key, access]) => {
  const [method, path] = key.split(" ") as [string, string];
  const source = path
    .split("/")
    .map((part) => (part === "*" ? ".*" : part.startsWith(":") ? "[^/]+" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return { method, regex: new RegExp(`^${source}/?$`), access };
});

/** Zugriffsregel einer Anfrage; unbekannte Routen verlangen `admin`. */
export function accessFor(method: string, path: string): Access {
  const m = method.toUpperCase();
  return compiled.find((r) => r.method === m && r.regex.test(path))?.access ?? "admin";
}

export function roleAllows(role: UserRole, access: Access): boolean {
  return access === "public" || RANK[role] >= RANK[access];
}

/** Schlüssel einer registrierten Route (`GET /api/tasks/:id`) in der Tabelle? Für den Test über alle Routen. */
export function hasAccessRule(method: string, path: string): boolean {
  return `${method.toUpperCase()} ${path}` in ROUTE_ACCESS;
}
