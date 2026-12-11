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
  "POST /api/auth/local/password": "viewer",
  "GET /api/me": "viewer",
  "POST /api/events-ticket": "viewer",
  // Persönliche API-Tokens (Entscheidung 0032): eigene; admin sieht und widerruft alle
  "GET /api/api-tokens": "viewer",
  "POST /api/api-tokens": "viewer",
  "DELETE /api/api-tokens/:id": "viewer",
  // Benutzer verwalten
  "GET /api/users": "admin",
  "GET /api/users/names": "viewer",
  "PATCH /api/users/:id": "admin",
  "POST /api/users": "admin",
  "POST /api/users/:id/password-reset": "admin",
  // Ansehen
  "GET /api/projects": "viewer",
  "GET /api/projects/:id": "viewer",
  "GET /api/tasks": "viewer",
  "GET /api/tasks/:id": "viewer",
  "GET /api/tasks/:id/plans": "viewer",
  "GET /api/tasks/:id/runs": "viewer",
  "GET /api/plans": "viewer",
  "GET /api/plans/:id": "viewer",
  "GET /api/plans/:id/reviews": "viewer",
  "GET /api/runs": "viewer",
  "GET /api/runs/:id": "viewer",
  "GET /api/runs/:id/events": "viewer",
  "GET /api/runs/:id/patch": "viewer",
  "GET /api/runs/:id/log": "viewer",
  "GET /api/runs/:id/review": "viewer",
  "GET /api/settings": "viewer",
  "GET /api/queue": "viewer",
  "GET /api/projects/:id/settings": "viewer",
  "GET /api/projects/:id/settings/history": "viewer",
  "GET /api/projects/:id/flaky-tests": "viewer",
  "GET /api/projects/:id/learning": "viewer",
  "GET /api/projects/:id/usage": "viewer",
  "GET /api/plugins": "viewer",
  "GET /api/plugins/*": "viewer",
  // Aufgaben anlegen, kommentieren, abbrechen, wiederholen, Pläne entscheiden
  "POST /api/tasks": "member",
  "POST /api/tasks/:id/cancel": "member",
  "POST /api/tasks/:id/retry": "member",
  "POST /api/tasks/:id/request-changes": "member",
  "POST /api/tasks/:id/start": "member",
  "POST /api/tasks/:id/pause": "member",
  "POST /api/tasks/:id/resume": "member",
  "POST /api/tasks/:id/archive": "member",
  "POST /api/tasks/:id/unarchive": "member",
  "POST /api/tasks/archive": "member",
  "POST /api/tasks/unarchive": "member",
  "POST /api/tasks/:id/ignore-dependency": "member",
  // Klärung im Ticket (Entscheidung 0034): Antworten, mit Annahmen weiter, abbrechen. In der Web-UI gilt bewusst nur die Rolle
  // (kein Abgleich mit requesters/approvers; die Login-Liste gilt nur für Kommentare im Ticket).
  "GET /api/tasks/:id/clarification": "viewer",
  "POST /api/tasks/:id/answers": "member",
  "POST /api/tasks/:id/proceed": "member",
  "POST /api/tasks/:id/abort": "member",
  "POST /api/plans/:id/approve": "member",
  "POST /api/plans/:id/reject": "member",
  // Projekte, Einstellungen, Plugin-Konfiguration, Patch löschen
  "POST /api/projects": "admin",
  "PATCH /api/projects/:id": "admin",
  "PATCH /api/settings": "admin",
  "POST /api/workers/net-check": "admin",
  "PATCH /api/workers/:id/settings": "admin",
  "PATCH /api/projects/:id/settings": "admin",
  "PUT /api/plugins/*": "admin",
  "POST /api/plugins/@quine/plugin-auth-local/first-admin": "admin",
  "DELETE /api/runs/:id/patch": "admin",
  // Agenten (Entscheidung 0036): Standards nur admin; je Projekt vorerst admin (mit #63/#287 `agents.configure`)
  "GET /api/agent-defaults": "admin",
  "PUT /api/agent-defaults": "admin",
  "GET /api/projects/:id/agents": "admin",
  "PUT /api/projects/:id/agents": "admin",
  "POST /api/projects/:id/agents": "admin",
  "POST /api/projects/:id/agents/:agentId/reset": "admin",
  "DELETE /api/projects/:id/agents/:agentId": "admin",
  // Export (Entscheidung 0024): liest auch Benutzer und Plugin-Konfiguration
  "POST /api/export": "admin",
  // Import (Entscheidung 0024): legt Projekte, Aufgaben, Einstellungen, Plugin-Konfiguration und Benutzer an
  "POST /api/import/preview": "admin",
  "POST /api/import": "admin",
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

/**
 * Aktionen der Web-UI: Die einzige Zuordnung Aktion → Routen (`METHODE /api/pfad`, Schlüssel wie in `ROUTE_ACCESS`).
 * `GET /api/me` liefert daraus, was die Rolle darf; die UI hat keine eigene Tabelle. Die nötige Rolle einer Aktion ist die
 * höchste Rolle aller ihrer Routen.
 */
export const UI_ACTIONS = {
  createTask: ["POST /api/tasks"],
  decidePlan: ["POST /api/plans/:id/approve", "POST /api/plans/:id/reject"],
  ignoreDependency: ["POST /api/tasks/:id/ignore-dependency"],
  answerQuestions: ["POST /api/tasks/:id/answers", "POST /api/tasks/:id/proceed", "POST /api/tasks/:id/abort"],
  cancelTask: ["POST /api/tasks/:id/cancel"],
  retryTask: ["POST /api/tasks/:id/retry"],
  startTask: ["POST /api/tasks/:id/start"],
  pauseTask: ["POST /api/tasks/:id/pause", "POST /api/tasks/:id/resume"],
  archiveTask: ["POST /api/tasks/:id/archive", "POST /api/tasks/:id/unarchive", "POST /api/tasks/archive", "POST /api/tasks/unarchive"],
  requestChanges: ["POST /api/tasks/:id/request-changes"],
  manageProjects: ["POST /api/projects", "PATCH /api/projects/:id", "PATCH /api/projects/:id/settings"],
  configurePlugins: ["PUT /api/plugins/*", "POST /api/plugins/@quine/plugin-auth-local/first-admin"],
  saveSettings: ["PATCH /api/settings", "PATCH /api/workers/:id/settings"],
  checkNetwork: ["POST /api/workers/net-check"],
  deletePatch: ["DELETE /api/runs/:id/patch"],
  manageUsers: ["GET /api/users", "PATCH /api/users/:id", "POST /api/users", "POST /api/users/:id/password-reset"],
  configureAgents: ["PUT /api/agent-defaults", "PUT /api/projects/:id/agents", "POST /api/projects/:id/agents", "POST /api/projects/:id/agents/:agentId/reset", "DELETE /api/projects/:id/agents/:agentId"],
  transferData: ["POST /api/export", "POST /api/import/preview", "POST /api/import"],
} as const satisfies Record<string, readonly string[]>;

export type UiAction = keyof typeof UI_ACTIONS;

/** Mutierende Routen ohne UI-Aktion, je mit Begründung. Sparsam halten: Neue Routen gehören zu einer Aktion. */
export const UI_ACTION_EXCEPTIONS: Readonly<Record<string, string>> = {
  "POST /api/auth/:provider/start": "Anmeldung, ohne Sitzung (public)",
  "POST /api/auth/:provider/complete": "Anmeldung, ohne Sitzung (public)",
  "POST /api/auth/logout": "jeder angemeldete Benutzer darf sich abmelden",
  "POST /api/auth/local/password": "jeder angemeldete Benutzer darf sein eigenes Passwort ändern (Entscheidung 0023)",
  "POST /api/events-ticket": "technisch: Ticket für die Live-Verbindung, kein Knopf",
  "POST /api/api-tokens": "jeder angemeldete Benutzer darf eigene API-Tokens anlegen, Höchstrolle bis zur eigenen Rolle (Entscheidung 0032)",
  "DELETE /api/api-tokens/:id": "jeder angemeldete Benutzer darf eigene API-Tokens widerrufen; admin alle (Entscheidung 0032)",
};

const ROLE_ORDER: UserRole[] = ["viewer", "member", "admin"];

/** Erlaubte UI-Aktionen und je Aktion die nötige Rolle. Ohne Rolle (kein auth-Plugin) ist alles erlaubt. */
export function uiActions(role: UserRole | undefined): { actions: Record<UiAction, boolean>; required: Record<UiAction, UserRole> } {
  const actions = {} as Record<UiAction, boolean>;
  const required = {} as Record<UiAction, UserRole>;
  for (const [name, routes] of Object.entries(UI_ACTIONS) as [UiAction, readonly string[]][]) {
    const accesses = routes.map((r) => ROUTE_ACCESS[r] ?? "admin");
    required[name] = accesses.reduce<UserRole>((max, a) => (a !== "public" && ROLE_ORDER.indexOf(a) > ROLE_ORDER.indexOf(max) ? a : max), "viewer");
    actions[name] = role === undefined || accesses.every((a) => roleAllows(role, a));
  }
  return { actions, required };
}
