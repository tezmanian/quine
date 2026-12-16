import type { UserRole } from "@quine/plugin-sdk";

/**
 * Rollen und Rechte (Entscheidung 0038, ersetzt die Rollentabelle von 0017). Eine Quelle der Wahrheit mit zwei Tabellen:
 *
 * - `RIGHTS`: Recht → Mindestrolle, und ob das Recht je Projekt oder global gilt.
 * - `ROUTE_RIGHTS`: Route → Recht (oder `public`: ohne Sitzung erreichbar, nur das UI-Token ist nötig: Anmeldung).
 *
 * Jede Route unter `/api` steht in `ROUTE_RIGHTS` (`roles.test.ts` lässt jede fehlende Zuordnung scheitern). Eine Route, die
 * dort fehlt, verlangt `admin` (nicht „offen“). Rechte je Projekt gelten mit der wirksamen Rolle im Projekt (`effectiveRole`),
 * globale Rechte mit der globalen Rolle.
 */

/** Die Rollen des SDK (`viewer`, `member`, `admin`) plus `maintainer` (Server-Typ, siehe inbox/2026-12-11-rollen-sdk.md). */
export type Role = UserRole | "maintainer";
/** Rolle eines Benutzers in einem Projekt; `none` heißt kein Zugang (das Projekt ist unsichtbar). */
export type ProjectRole = Role | "none";
export type Access = "public" | Role;

export const ROLES: readonly Role[] = ["viewer", "member", "maintainer", "admin"];
export const PROJECT_ROLES: readonly ProjectRole[] = ["none", ...ROLES];

const RANK: Record<ProjectRole, number> = { none: -1, viewer: 0, member: 1, maintainer: 2, admin: 3 };

export const rankOf = (role: ProjectRole): number => RANK[role];
export const isRole = (value: unknown): value is Role => typeof value === "string" && (ROLES as readonly string[]).includes(value);
export const isProjectRole = (value: unknown): value is ProjectRole => typeof value === "string" && (PROJECT_ROLES as readonly string[]).includes(value);
/** Die kleinere der beiden Rollen */
export const minRole = <T extends ProjectRole>(a: T, b: T): T => (RANK[a] <= RANK[b] ? a : b);
/** Die größere der beiden Rollen */
export const maxRole = <T extends ProjectRole>(a: T, b: T): T => (RANK[a] >= RANK[b] ? a : b);

export type RightScope = "project" | "global";

export interface RightDef {
  /** Mindestrolle */
  min: Role;
  /** `project`: gilt mit der Rolle im Projekt; `global`: gilt mit der globalen Rolle */
  scope: RightScope;
  /** Kein Weg im Server nutzt das Recht schon (Entscheidung 0038 nennt es); es steht hier, damit die Tabelle vollständig ist */
  reserved?: true;
  /** Höchste Rolle, die jemand mit diesem Recht vergeben darf (nur `members.manage`); Admins sind nie begrenzt */
  grantCeiling?: Role;
}

export const RIGHTS = {
  // Anmeldung und Konto: jeder angemeldete Benutzer
  session: { min: "viewer", scope: "global" },
  // Ansehen
  view: { min: "viewer", scope: "project" },
  "settings.view": { min: "viewer", scope: "global" },
  // Mitglied
  "task.create": { min: "member", scope: "project" },
  "task.manage": { min: "member", scope: "project" },
  "task.answer": { min: "member", scope: "project" },
  // Maintainer
  "plan.approve": { min: "maintainer", scope: "project" },
  "dependency.ignore": { min: "maintainer", scope: "project" },
  "project.configure": { min: "maintainer", scope: "project" },
  "audit.view": { min: "maintainer", scope: "project" },
  "members.manage": { min: "maintainer", scope: "project", grantCeiling: "maintainer" },
  "pr.merge": { min: "maintainer", scope: "project" },
  "agents.configure": { min: "maintainer", scope: "project", reserved: true },
  "secrets.write": { min: "maintainer", scope: "project", reserved: true },
  // Admin
  "patch.delete": { min: "admin", scope: "project" },
  "project.create": { min: "admin", scope: "global" },
  "users.manage": { min: "admin", scope: "global" },
  "settings.manage": { min: "admin", scope: "global" },
  "workers.manage": { min: "admin", scope: "global" },
  "plugins.manage": { min: "admin", scope: "global" },
  "data.transfer": { min: "admin", scope: "global" },
  "skills.manage": { min: "admin", scope: "global" },
  "standards.manage": { min: "admin", scope: "global", reserved: true },
} as const satisfies Record<string, RightDef>;

export type Right = keyof typeof RIGHTS;
export const RIGHT_NAMES = Object.keys(RIGHTS) as Right[];
const def = (right: Right): RightDef => RIGHTS[right];

/** Schlüssel: `METHODE /api/pfad` genau wie bei Hono registriert (`:name` = ein Pfadteil, `*` = beliebig viele). */
export const ROUTE_RIGHTS: Readonly<Record<string, Right | "public">> = {
  // Anmeldung
  "GET /api/auth/providers": "public",
  // Teams-Eingang (Entscheidung 0042): ohne Sitzung und ohne UI-Token; die Anmeldung ist das Bearer-Token der Aktivität (chat-inbound.ts)
  "POST /api/chat/teams/messages": "public",
  "POST /api/auth/:provider/start": "public",
  "POST /api/auth/:provider/complete": "public",
  "POST /api/auth/logout": "session",
  "POST /api/auth/local/password": "session",
  "GET /api/me": "session",
  "POST /api/events-ticket": "session",
  // Persönliche API-Tokens (Entscheidung 0032): eigene; admin sieht und widerruft alle
  "GET /api/api-tokens": "session",
  "POST /api/api-tokens": "session",
  "DELETE /api/api-tokens/:id": "session",
  // Chat-Konten (Entscheidung 0042): jeder angemeldete Benutzer bindet und löst nur seine eigenen
  "GET /api/chat/accounts": "session",
  "POST /api/chat/bind-code": "session",
  "DELETE /api/chat/accounts/:id": "session",
  // Gespeicherte Ansichten (Board, Archiv): eigene, kein Projektdatenzugriff
  "GET /api/views/saved": "session",
  "POST /api/views/saved": "session",
  "PATCH /api/views/saved/:id": "session",
  "DELETE /api/views/saved/:id": "session",
  // Benutzer verwalten
  "GET /api/users": "users.manage",
  "GET /api/users/names": "session",
  "PATCH /api/users/:id": "users.manage",
  "POST /api/users": "users.manage",
  "POST /api/users/:id/password-reset": "users.manage",
  // Hinweis zur Übernahme member → maintainer quittieren (Entscheidung 0038, Abschnitt 6)
  "POST /api/role-migration/ack": "users.manage",
  // Ansehen (Listen filtern nach Zugang, Einzelabrufe ohne Zugang sind 404)
  "GET /api/projects": "view",
  "GET /api/projects/:id": "view",
  "GET /api/tasks": "view",
  "GET /api/tasks/:id": "view",
  "GET /api/tasks/:id/plans": "view",
  "GET /api/tasks/:id/runs": "view",
  "GET /api/tasks/:id/changes": "view",
  "GET /api/tasks/:id/chat": "view",
  "GET /api/plans": "view",
  "GET /api/plans/:id": "view",
  "GET /api/plans/:id/reviews": "view",
  "GET /api/runs": "view",
  "GET /api/runs/:id": "view",
  "GET /api/runs/:id/events": "view",
  "GET /api/runs/:id/patch": "view",
  "GET /api/runs/:id/artifacts": "view",
  "GET /api/runs/:id/artifacts/file": "view",
  "GET /api/runs/:id/artifacts.zip": "view",
  "GET /api/runs/:id/preview": "view",
  "GET /api/runs/:id/preview/image": "view",
  "GET /api/runs/:id/log": "view",
  "GET /api/runs/:id/review": "view",
  "GET /api/settings": "settings.view",
  "GET /api/queue": "view",
  "GET /api/cockpit": "view",
  "GET /api/projects/:id/settings": "view",
  "GET /api/projects/:id/settings/history": "view",
  "GET /api/projects/:id/flaky-tests": "view",
  "GET /api/projects/:id/learning": "view",
  "GET /api/projects/:id/review-stats": "view",
  "GET /api/projects/:id/usage": "view",
  "GET /api/projects/:id/stage-stats": "view",
  "GET /api/projects/:id/quality": "view",
  "GET /api/plugins": "settings.view",
  // Auch `GET /api/plugins/<name>/history` (Verlauf aus dem Audit-Log): der Handler verlangt zusätzlich admin
  "GET /api/plugins/*": "settings.view",
  // Hinweis auf neue Version: nur admin (löst höchstens alle 15 min einen Abruf beim SCM aus)
  "GET /api/system/version": "settings.manage",
  "GET /api/system/pause": "settings.view",
  "GET /api/workers/metrics": "settings.view",
  "POST /api/system/pause": "workers.manage",
  "POST /api/system/resume": "workers.manage",
  // Audit-Log: Admins sehen alles, Maintainer die Einträge ihrer Projekte (Filter je Eintrag im Handler, `bulk`)
  "GET /api/audit": "audit.view",
  "GET /api/audit/export": "audit.view",
  // Aufgaben anlegen, kommentieren, abbrechen, wiederholen
  "POST /api/tasks": "task.create",
  "POST /api/tasks/:id/cancel": "task.manage",
  "POST /api/tasks/:id/retry": "task.manage",
  "POST /api/tasks/:id/request-changes": "task.manage",
  "POST /api/tasks/:id/merge": "pr.merge",
  "POST /api/tasks/:id/start": "task.manage",
  "POST /api/tasks/:id/pause": "task.manage",
  "POST /api/tasks/:id/resume": "task.manage",
  "POST /api/tasks/:id/archive": "task.manage",
  "POST /api/tasks/:id/unarchive": "task.manage",
  "POST /api/tasks/archive": "task.manage",
  "POST /api/tasks/unarchive": "task.manage",
  "POST /api/tasks/:id/ignore-dependency": "dependency.ignore",
  // Klärung im Ticket (Entscheidung 0034): Antworten, mit Annahmen weiter, abbrechen. In der Web-UI gilt nur das Recht. Im Ticket gilt
  // dasselbe Recht für Logins mit Konto (Entscheidung 0038, Baustein C), die Login-Liste (requesters/approvers) nur für Logins ohne Konto.
  "GET /api/tasks/:id/clarification": "view",
  "POST /api/tasks/:id/answers": "task.answer",
  "POST /api/tasks/:id/proceed": "task.answer",
  "POST /api/tasks/:id/abort": "task.answer",
  // Pläne entscheiden
  "POST /api/plans/:id/approve": "plan.approve",
  "POST /api/plans/:id/reject": "plan.approve",
  // Folge-Ticket für offene Review-Befunde: lesen mit `view`, anlegen und verwerfen wie Pläne entscheiden
  "GET /api/tasks/:id/follow-up": "view",
  "POST /api/tasks/:id/follow-up/create": "plan.approve",
  "POST /api/tasks/:id/follow-up/dismiss": "plan.approve",
  // Projekte, Einstellungen, Plugin-Konfiguration, Patch löschen
  "POST /api/projects": "project.create",
  "PATCH /api/projects/:id": "project.configure",
  "PATCH /api/settings": "settings.manage",
  "POST /api/workers/net-check": "workers.manage",
  "PATCH /api/workers/:id/settings": "workers.manage",
  "PATCH /api/projects/:id/settings": "project.configure",
  "POST /api/projects/:id/branch-preview": "project.configure",
  "PUT /api/plugins/*": "plugins.manage",
  "POST /api/plugins/@quine/plugin-auth-local/first-admin": "plugins.manage",
  // Verbindungstest `POST /api/plugins/<name>/check` (Plugin-Namen enthalten „/“, deshalb Platzhalter am Ende; nach first-admin, das zuerst passt)
  "POST /api/plugins/*": "plugins.manage",
  "DELETE /api/runs/:id/patch": "patch.delete",
  "DELETE /api/runs/:id/artifacts": "patch.delete",
  // Nachweise (Entscheidung 0043, Baustein A): ansehen viewer, Notiz anlegen member, löschen admin (wie Patch/Artefakte löschen)
  "GET /api/projects/:id/evidence": "view",
  "GET /api/evidence/:id": "view",
  "GET /api/evidence/:id/file": "view",
  "POST /api/projects/:id/evidence": "task.create",
  "DELETE /api/evidence/:id": "patch.delete",
  // Analyzer-Lauf (Entscheidung 0043, Baustein C): Vorschläge ansehen viewer; Lauf starten, bestätigen, verwerfen member (wie Aufgaben anlegen)
  "GET /api/projects/:id/proposals": "view",
  "POST /api/projects/:id/analyze": "task.create",
  "POST /api/projects/:id/proposals/:proposalId/confirm": "task.create",
  "POST /api/projects/:id/proposals/:proposalId/dismiss": "task.create",
  // Automatisierungen (Entscheidung 0047, Baustein A): ansehen viewer; anlegen, ändern, löschen und von Hand auslösen wie die Projekteinstellungen (project.configure)
  "GET /api/projects/:id/automations": "view",
  "GET /api/projects/:id/automations/:aid/runs": "view",
  "POST /api/projects/:id/automations": "project.configure",
  "PATCH /api/projects/:id/automations/:aid": "project.configure",
  "DELETE /api/projects/:id/automations/:aid": "project.configure",
  "POST /api/projects/:id/automations/:aid/run": "project.configure",
  // Projektrollen (Entscheidung 0038, Abschnitt 2): Maintainer vergeben bis maintainer, Admins alles
  "GET /api/projects/:id/members": "members.manage",
  "GET /api/projects/:id/members/history": "members.manage",
  "PUT /api/projects/:id/members/:userId": "members.manage",
  "DELETE /api/projects/:id/members/:userId": "members.manage",
  // Agenten (Entscheidung 0036): Standards und je Projekt vorerst nur admin (globales Recht `settings.manage`; später `agents.configure`)
  "GET /api/agent-defaults": "settings.manage",
  "PUT /api/agent-defaults": "settings.manage",
  "GET /api/projects/:id/agents": "settings.manage",
  "GET /api/projects/:id/agents/:agentId/history": "settings.manage",
  "PUT /api/projects/:id/agents": "settings.manage",
  "POST /api/projects/:id/agents": "settings.manage",
  "POST /api/projects/:id/agents/:agentId/reset": "settings.manage",
  "DELETE /api/projects/:id/agents/:agentId": "settings.manage",
  // Externe MCP-Server und Tresor (Entscheidung 0037): nur admin; Geheimnisse sind nie lesbar
  // Zugangsdaten der Coding-Agenten (Entscheidung 0048): nur admin, Werte nie lesbar
  "GET /api/agent-secrets": "settings.manage",
  "PUT /api/agent-secrets/:name": "settings.manage",
  "DELETE /api/agent-secrets/:name": "settings.manage",
  "PUT /api/projects/:id/agent-secrets/:name": "settings.manage",
  "DELETE /api/projects/:id/agent-secrets/:name": "settings.manage",
  "POST /api/agent-secrets/:name/test": "settings.manage",
  "POST /api/projects/:id/agent-secrets/:name/test": "settings.manage",
  "GET /api/secrets": "settings.manage",
  "PUT /api/secrets/:scope/:name": "settings.manage",
  "DELETE /api/secrets/:scope/:name": "settings.manage",
  "GET /api/mcp-templates": "settings.manage",
  "PUT /api/mcp-templates/:tid": "settings.manage",
  "DELETE /api/mcp-templates/:tid": "settings.manage",
  "GET /api/projects/:id/repos": "settings.manage",
  "PUT /api/projects/:id/repos": "settings.manage",
  "POST /api/projects/:id/repos/check": "settings.manage",
  // Lesen der Serverliste eines Projekts auch für Maintainer (Entscheidung 0037); die Antwort enthält nur Verweise `secret:<name>`, nie Werte
  "GET /api/projects/:id/mcp-servers": "project.configure",
  "PUT /api/projects/:id/mcp-servers/:sid": "settings.manage",
  "DELETE /api/projects/:id/mcp-servers/:sid": "settings.manage",
  "POST /api/projects/:id/mcp-servers/from-template": "settings.manage",
  "POST /api/projects/:id/mcp-servers/:sid/test": "settings.manage",
  "GET /api/projects/:id/mcp-servers/:sid/test": "settings.manage",
  // Benachrichtigungen: Ziele ansehen viewer, ändern und testen maintainer; Vorlagen nur admin; die Markierung „intern“ setzt nur ein Admin (im Handler)
  "GET /api/projects/:id/notifications": "view",
  "PUT /api/projects/:id/notifications/:nid": "project.configure",
  "DELETE /api/projects/:id/notifications/:nid": "project.configure",
  "POST /api/projects/:id/notifications/from-template": "project.configure",
  "POST /api/projects/:id/notifications/:nid/test": "project.configure",
  "GET /api/notification-templates": "settings.manage",
  "PUT /api/notification-templates/:tid": "settings.manage",
  "DELETE /api/notification-templates/:tid": "settings.manage",
  // Skill-Sammlung (Entscheidung 0036, Baustein D): nur admin
  "GET /api/skills": "skills.manage",
  "POST /api/skills": "skills.manage",
  "POST /api/skills/git": "skills.manage",
  "GET /api/skills/:name": "skills.manage",
  "POST /api/skills/:name/update/preview": "skills.manage",
  "POST /api/skills/:name/update/apply": "skills.manage",
  "DELETE /api/skills/:name": "skills.manage",
  "DELETE /api/skills/:name/:stand": "skills.manage",
  "GET /api/skills/:name/:stand/files": "skills.manage",
  // Export (Entscheidung 0024): liest auch Benutzer und Plugin-Konfiguration
  "POST /api/export": "data.transfer",
  // Import (Entscheidung 0024): legt Projekte, Aufgaben, Einstellungen, Plugin-Konfiguration und Benutzer an
  "POST /api/import/preview": "data.transfer",
  "POST /api/import": "data.transfer",
};

/** Route → Mindestrolle (abgeleitet aus `ROUTE_RIGHTS` und `RIGHTS`); `public` ohne Sitzung. */
export const ROUTE_ACCESS: Readonly<Record<string, Access>> = Object.fromEntries(
  Object.entries(ROUTE_RIGHTS).map(([route, right]) => [route, right === "public" ? "public" : def(right).min]),
);

const compiled = Object.entries(ROUTE_RIGHTS).map(([key, right]) => {
  const [method, path] = key.split(" ") as [string, string];
  const source = path
    .split("/")
    .map((part) => (part === "*" ? ".*" : part.startsWith(":") ? "[^/]+" : part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")))
    .join("/");
  return { key, method, regex: new RegExp(`^${source}/?$`), right };
});

/** Die Zeile aus `ROUTE_RIGHTS`, die zu einer Anfrage passt (Schlüssel und Recht); `undefined` bei unbekannten Routen. */
export function matchRoute(method: string, path: string): { key: string; right: Right | "public" } | undefined {
  const m = method.toUpperCase();
  const found = compiled.find((r) => r.method === m && r.regex.test(path));
  return found ? { key: found.key, right: found.right } : undefined;
}

/** Recht einer Anfrage; unbekannte Routen verlangen `users.manage` (= `admin`, global). */
export function rightFor(method: string, path: string): Right | "public" {
  return matchRoute(method, path)?.right ?? "users.manage";
}

/** Zugriffsregel einer Anfrage; unbekannte Routen verlangen `admin`. */
export function accessFor(method: string, path: string): Access {
  const right = rightFor(method, path);
  return right === "public" ? "public" : def(right).min;
}

export function roleAllows(role: Role, access: Access): boolean {
  return access === "public" || RANK[role] >= RANK[access];
}

/** Hat jemand mit dieser Rolle das Recht (ohne Blick auf Projekt oder global)? */
export const roleHasRight = (role: ProjectRole, right: Right): boolean => RANK[role] >= RANK[def(right).min];
export const scopeOf = (right: Right): RightScope => def(right).scope;
export const grantCeilingOf = (right: Right): Role | undefined => (def(right) as RightDef).grantCeiling;
/** Alle Rechte, die eine Rolle hat; `global` oder `project` schränkt auf einen Geltungsbereich ein. */
export function rightsOf(role: ProjectRole, scope?: RightScope): Right[] {
  return RIGHT_NAMES.filter((r) => (scope === undefined || def(r).scope === scope) && roleHasRight(role, r));
}

/** Was in einer Anfrage das Projekt bestimmt (Pfad, Aufgabe, Plan, Lauf, Body, Sammelaktion oder gar keins). */
export type ProjectResolver = "project" | "task" | "plan" | "run" | "evidence" | "body" | "bulk" | "collection" | "none";

/**
 * Wie das Projekt einer Route bestimmt wird. Rechte mit `scope: "global"` brauchen keins. Rechte je Projekt brauchen eines der
 * Verfahren; `collection` sind Listen ohne festes Projekt (sie filtern nach Zugang), `bulk` Sammelaktionen (je ID geprüft).
 */
export function resolverOf(key: string): ProjectResolver {
  const [method, path] = key.split(" ") as [string, string];
  const right = ROUTE_RIGHTS[key];
  if (right === undefined || right === "public" || def(right).scope === "global") return "none";
  const parts = path.split("/"); // ["", "api", "tasks", ":id", ...]
  const root = parts[2];
  const hasId = parts[3] !== undefined && parts[3].startsWith(":");
  if (root === "projects" && hasId) return "project";
  if (root === "tasks" && hasId) return "task";
  if (root === "plans" && hasId) return "plan";
  if (root === "runs" && hasId) return "run";
  if (root === "evidence" && hasId) return "evidence";
  if (method === "POST" && path === "/api/tasks") return "body";
  if (method === "POST" && (path === "/api/tasks/archive" || path === "/api/tasks/unarchive")) return "bulk";
  if (method === "GET" && (path === "/api/audit" || path === "/api/audit/export")) return "bulk";
  if (method === "GET" && ["/api/projects", "/api/tasks", "/api/plans", "/api/runs", "/api/queue", "/api/cockpit"].includes(path)) return "collection";
  return "none";
}

/**
 * Aktionen der Web-UI: Die einzige Zuordnung Aktion → Routen (`METHODE /api/pfad`, Schlüssel wie in `ROUTE_RIGHTS`).
 * `GET /api/me` liefert daraus, was die Rolle darf; die UI hat keine eigene Tabelle. Die nötige Rolle einer Aktion ist die
 * höchste Rolle aller ihrer Routen.
 */
export const UI_ACTIONS = {
  createTask: ["POST /api/tasks"],
  analyzeProject: ["POST /api/projects/:id/analyze"],
  configureAutomations: [
    "POST /api/projects/:id/automations",
    "PATCH /api/projects/:id/automations/:aid",
    "DELETE /api/projects/:id/automations/:aid",
    "POST /api/projects/:id/automations/:aid/run",
  ],
  decideProposal: ["POST /api/projects/:id/proposals/:proposalId/confirm", "POST /api/projects/:id/proposals/:proposalId/dismiss"],
  // Das Folge-Ticket für offene Review-Befunde anzulegen oder zu verwerfen verlangt dasselbe Recht wie ein Plan (`plan.approve`)
  decidePlan: [
    "POST /api/plans/:id/approve",
    "POST /api/plans/:id/reject",
    "POST /api/tasks/:id/follow-up/create",
    "POST /api/tasks/:id/follow-up/dismiss",
  ],
  ignoreDependency: ["POST /api/tasks/:id/ignore-dependency"],
  answerQuestions: [
    "POST /api/tasks/:id/answers",
    "POST /api/tasks/:id/proceed",
    "POST /api/tasks/:id/abort",
  ],
  cancelTask: ["POST /api/tasks/:id/cancel"],
  retryTask: ["POST /api/tasks/:id/retry"],
  startTask: ["POST /api/tasks/:id/start"],
  pauseTask: [
    "POST /api/tasks/:id/pause",
    "POST /api/tasks/:id/resume",
  ],
  archiveTask: [
    "POST /api/tasks/:id/archive",
    "POST /api/tasks/:id/unarchive",
    "POST /api/tasks/archive",
    "POST /api/tasks/unarchive",
  ],
  requestChanges: ["POST /api/tasks/:id/request-changes"],
  mergePullRequest: ["POST /api/tasks/:id/merge"],
  manageRepos: [
    "PUT /api/projects/:id/repos",
    "POST /api/projects/:id/repos/check",
  ],
  manageProjects: [
    "POST /api/projects",
    "PATCH /api/projects/:id",
    "PATCH /api/projects/:id/settings",
    "POST /api/projects/:id/branch-preview",
  ],
  manageMembers: [
    "PUT /api/projects/:id/members/:userId",
    "DELETE /api/projects/:id/members/:userId",
  ],
  configurePlugins: [
    "PUT /api/plugins/*",
    "POST /api/plugins/*",
    "POST /api/plugins/@quine/plugin-auth-local/first-admin",
  ],
  saveSettings: [
    "PATCH /api/settings",
    "PATCH /api/workers/:id/settings",
  ],
  checkNetwork: ["POST /api/workers/net-check"],
  pauseSystem: [
    "POST /api/system/pause",
    "POST /api/system/resume",
  ],
  deletePatch: [
    "DELETE /api/runs/:id/patch",
    "DELETE /api/runs/:id/artifacts",
  ],
  viewSystem: ["GET /api/system/version"],
  viewAudit: [
    "GET /api/audit",
    "GET /api/audit/export",
  ],
  manageUsers: [
    "GET /api/users",
    "PATCH /api/users/:id",
    "POST /api/users",
    "POST /api/users/:id/password-reset",
    "POST /api/role-migration/ack",
  ],
  configureAgents: [
    "PUT /api/agent-defaults",
    "PUT /api/projects/:id/agents",
    "POST /api/projects/:id/agents",
    "POST /api/projects/:id/agents/:agentId/reset",
    "DELETE /api/projects/:id/agents/:agentId",
  ],
  configureAgentSecrets: [
    "PUT /api/agent-secrets/:name",
    "DELETE /api/agent-secrets/:name",
    "PUT /api/projects/:id/agent-secrets/:name",
    "DELETE /api/projects/:id/agent-secrets/:name",
    "POST /api/agent-secrets/:name/test",
    "POST /api/projects/:id/agent-secrets/:name/test",
  ],
  configureMcp: [
    "PUT /api/secrets/:scope/:name",
    "DELETE /api/secrets/:scope/:name",
    "PUT /api/mcp-templates/:tid",
    "DELETE /api/mcp-templates/:tid",
    "PUT /api/projects/:id/mcp-servers/:sid",
    "DELETE /api/projects/:id/mcp-servers/:sid",
    "POST /api/projects/:id/mcp-servers/from-template",
    "POST /api/projects/:id/mcp-servers/:sid/test",
  ],
  configureNotifications: [
    "PUT /api/projects/:id/notifications/:nid",
    "DELETE /api/projects/:id/notifications/:nid",
    "POST /api/projects/:id/notifications/from-template",
    "POST /api/projects/:id/notifications/:nid/test",
  ],
  manageNotificationTemplates: [
    "PUT /api/notification-templates/:tid",
    "DELETE /api/notification-templates/:tid",
  ],
  transferData: [
    "POST /api/export",
    "POST /api/import/preview",
    "POST /api/import",
  ],
  manageSkills: [
    "POST /api/skills",
    "POST /api/skills/git",
    "POST /api/skills/:name/update/preview",
    "POST /api/skills/:name/update/apply",
    "DELETE /api/skills/:name",
    "DELETE /api/skills/:name/:stand",
  ],
} as const satisfies Record<string, readonly string[]>;

export type UiAction = keyof typeof UI_ACTIONS;

/** Mutierende Routen ohne UI-Aktion, je mit Begründung. Sparsam halten: Neue Routen gehören zu einer Aktion. */
export const UI_ACTION_EXCEPTIONS: Readonly<Record<string, string>> = {
  "POST /api/auth/:provider/start": "Anmeldung, ohne Sitzung (public)",
  "POST /api/auth/:provider/complete": "Anmeldung, ohne Sitzung (public)",
  "POST /api/auth/logout": "jeder angemeldete Benutzer darf sich abmelden",
  "POST /api/auth/local/password": "jeder angemeldete Benutzer darf sein eigenes Passwort ändern (Entscheidung 0023)",
  "POST /api/projects/:id/evidence": "Nachweis-Notizen (Entscheidung 0043, Baustein A): noch kein Knopf in der Web-UI",
  "DELETE /api/evidence/:id": "Nachweis löschen (Entscheidung 0043, Baustein A): noch kein Knopf in der Web-UI",
  "POST /api/chat/teams/messages": "Teams-Eingang (Entscheidung 0042, Baustein D), ohne Sitzung (public); Anmeldung ist das Bearer-Token der Aktivität",
  "POST /api/events-ticket": "technisch: Ticket für die Live-Verbindung, kein Knopf",
  "POST /api/api-tokens": "jeder angemeldete Benutzer darf eigene API-Tokens anlegen, Höchstrolle bis zur eigenen Rolle (Entscheidung 0032)",
  "DELETE /api/api-tokens/:id": "jeder angemeldete Benutzer darf eigene API-Tokens widerrufen; admin alle (Entscheidung 0032)",
  "POST /api/chat/bind-code": "jeder angemeldete Benutzer darf für sein eigenes Profil einen Einmalcode für ein Chat-Konto anfordern (Entscheidung 0042; Profil → Chat-Konten)",
  "DELETE /api/chat/accounts/:id": "jeder angemeldete Benutzer darf eigene Chat-Konten lösen (Entscheidung 0042; Profil → Chat-Konten)",
  "POST /api/views/saved": "jeder angemeldete Benutzer darf eigene Ansichten speichern (kein Projektdatenzugriff)",
  "PATCH /api/views/saved/:id": "jeder angemeldete Benutzer darf eigene Ansichten ändern",
  "DELETE /api/views/saved/:id": "jeder angemeldete Benutzer darf eigene Ansichten löschen",
};

const accessOf = (route: string): Access => ROUTE_ACCESS[route] ?? "admin";

/** Höchste Mindestrolle der Routen einer Aktion. */
function requiredRoleOf(routes: readonly string[]): Role {
  return routes.reduce<Role>((max, r) => {
    const a = accessOf(r);
    return a !== "public" && RANK[a] > RANK[max] ? a : max;
  }, "viewer");
}

/**
 * Erlaubte UI-Aktionen und je Aktion die nötige Rolle. Ohne Rolle (kein auth-Plugin) ist alles erlaubt. `role` ist eine einzelne
 * Rolle (die globale oder die in einem Projekt); `none` darf nichts.
 */
export function uiActions(role: ProjectRole | undefined): { actions: Record<UiAction, boolean>; required: Record<UiAction, Role> } {
  const actions = {} as Record<UiAction, boolean>;
  const required = {} as Record<UiAction, Role>;
  for (const [name, routes] of Object.entries(UI_ACTIONS) as [UiAction, readonly string[]][]) {
    required[name] = requiredRoleOf(routes);
    actions[name] = role === undefined || (role !== "none" && roleAllows(role, required[name]));
  }
  return { actions, required };
}

/** Schlüssel einer registrierten Route (`GET /api/tasks/:id`) in der Tabelle? Für den Test über alle Routen. */
export function hasAccessRule(method: string, path: string): boolean {
  return `${method.toUpperCase()} ${path}` in ROUTE_RIGHTS;
}

/** Wer fragt: nur die Felder, die für die Rolle zählen (siehe `Actor` in auth.ts). */
export interface RoleActor {
  id: string;
  /** Globale Rolle, schon durch die Höchstrolle eines API-Tokens begrenzt */
  role: Role;
  /** Rolle des Benutzers ohne die Grenze des Tokens (fehlt: gleich `role`) */
  userRole?: Role;
  /** Höchstrolle des API-Tokens, mit dem die Anfrage kam */
  tokenMax?: Role;
}

/**
 * Wirksame Rolle im Projekt (Entscheidung 0038, Abschnitt 2): Admin ist immer Admin; sonst gilt die Projektrolle vor der globalen,
 * nach oben oder unten; `none` heißt kein Zugang. Ein API-Token begrenzt das Ergebnis auf seine Höchstrolle.
 * `projectRole`: der Eintrag des Benutzers im Projekt (`undefined`: keiner).
 */
export function effectiveRole(actor: RoleActor, projectRole: ProjectRole | undefined): ProjectRole {
  const user = actor.userRole ?? actor.role;
  const base: ProjectRole = user === "admin" ? "admin" : (projectRole ?? user);
  return actor.tokenMax === undefined ? base : minRole(base, actor.tokenMax);
}
