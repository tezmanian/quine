import { describe, expect, it } from "vitest";
import type { UserRole } from "@quine/plugin-sdk";
import { ROUTE_ACCESS, roleAllows } from "../../server/src/roles";
import { can, type Action } from "@/lib/permissions";

/** Welche Routen des Servers zu welcher Aktion der Oberfläche gehören. */
const ROUTES: Record<Action, string[]> = {
  createTask: ["POST /api/tasks"],
  decidePlan: ["POST /api/plans/:id/approve", "POST /api/plans/:id/reject"],
  cancelTask: ["POST /api/tasks/:id/cancel"],
  retryTask: ["POST /api/tasks/:id/retry"],
  startTask: ["POST /api/tasks/:id/start"],
  requestChanges: ["POST /api/tasks/:id/request-changes"],
  manageProjects: ["POST /api/projects", "PATCH /api/projects/:id"],
  configurePlugins: ["PUT /api/plugins/*"],
  saveSettings: ["PATCH /api/settings"],
  deletePatch: ["DELETE /api/runs/:id/patch"],
  manageUsers: ["GET /api/users", "PATCH /api/users/:id"],
};

describe("can(): passend zur Rollen-Tabelle des Servers (roles.ts)", () => {
  for (const [action, routes] of Object.entries(ROUTES) as [Action, string[]][]) {
    for (const role of ["viewer", "member", "admin"] as UserRole[]) {
      it(`${action} für ${role}`, () => {
        for (const route of routes) {
          const access = ROUTE_ACCESS[route];
          expect(access, route).toBeDefined();
          expect(can(role, action), `${route} für ${role}`).toBe(roleAllows(role, access!));
        }
      });
    }
  }

  it("ohne bekannte Rolle (kein auth-Plugin) bleibt alles erlaubt", () => {
    for (const action of Object.keys(ROUTES) as Action[]) expect(can(undefined, action)).toBe(true);
  });

  it("viewer darf nichts verändern", () => {
    for (const action of Object.keys(ROUTES) as Action[]) expect(can("viewer", action)).toBe(false);
  });
});
