import type { Id } from "@quine/plugin-sdk";
import { ApiError, notFound } from "./errors.js";
import type { ProjectRoles } from "./project-roles.js";
import { RIGHTS, effectiveRole, maxRole, rankOf, rightsOf, roleHasRight, type ProjectRole, type Right, type Role, type RoleActor } from "./roles.js";

/**
 * Zugang und Rechte (Entscheidung 0038): verbindet die Rechte-Tabelle (`roles.ts`) mit den Projektrollen (`project-roles.ts`).
 * Alles synchron; die Projektrollen müssen geladen sein (`ProjectRoles.load()` beim Start).
 */
export class Access {
  constructor(private readonly roles: ProjectRoles) {}

  /** Wirksame Rolle im Projekt: Admin immer Admin, sonst Projektrolle vor globaler; `none` = kein Zugang. */
  roleIn(actor: RoleActor, projectId: Id): ProjectRole {
    return effectiveRole(actor, this.roles.roleOf(actor.id, projectId));
  }

  /** Hat der Benutzer Zugang zum Projekt (Rolle mindestens `viewer`)? Sonst ist das Projekt für ihn unsichtbar. */
  canSee(actor: RoleActor, projectId: Id): boolean {
    return rankOf(this.roleIn(actor, projectId)) >= rankOf("viewer");
  }

  /** Recht je Projekt mit der Rolle im Projekt, globales Recht mit der globalen Rolle (`projectId` ist dann unwichtig). */
  can(actor: RoleActor, right: Right, projectId?: Id): boolean {
    if (RIGHTS[right].scope === "global" || projectId === undefined) return roleHasRight(actor.role, right);
    return roleHasRight(this.roleIn(actor, projectId), right);
  }

  /** Hat der Benutzer das Recht irgendwo (global oder in mindestens einem Projekt)? Für Sammelaktionen, die je Eintrag prüfen. */
  canAnywhere(actor: RoleActor, right: Right): boolean {
    if (roleHasRight(actor.role, right)) return true;
    if (RIGHTS[right].scope === "global") return false;
    return this.roles.rolesOf(actor.id).some((r) => roleHasRight(effectiveRole(actor, r.role), right));
  }

  /** Die höchste Rolle, die der Benutzer irgendwo hat (global oder in einem Projekt): Obergrenze für eigene API-Tokens. */
  highestRole(actor: RoleActor): Role {
    let best: Role = actor.userRole ?? actor.role;
    if (best === "admin") return best;
    for (const r of this.roles.rolesOf(actor.id)) if (r.role !== "none") best = maxRole(best, r.role);
    return best;
  }

  /** Rechte im Projekt (für `GET /api/me`) */
  rightsIn(actor: RoleActor, projectId: Id): Right[] {
    return rightsOf(this.roleIn(actor, projectId), "project");
  }

  /** Globale Rechte (für `GET /api/me`) */
  globalRights(actor: RoleActor): Right[] {
    return rightsOf(actor.role, "global");
  }
}

/**
 * Fehler, wenn der Benutzer in dem Projekt das Recht nicht hat (404 ohne Zugang, 403 sonst); `undefined`: erlaubt.
 * Gemeinsam für REST (`app.ts`) und die schreibenden MCP-Werkzeuge.
 */
export function denial(access: Access, actor: RoleActor, right: Right, projectId: Id, what: string, id: string): ApiError | undefined {
  if (!access.canSee(actor, projectId)) return notFound(what, id);
  return access.can(actor, right, projectId) ? undefined : new ApiError(403, "forbidden", "Dafür fehlt die Rolle");
}
