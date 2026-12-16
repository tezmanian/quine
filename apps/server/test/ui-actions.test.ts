import { describe, expect, it, vi } from "vitest";
import { ROUTE_ACCESS, UI_ACTIONS, UI_ACTION_EXCEPTIONS, roleAllows, uiActions, type Role, type UiAction } from "../src/roles.js";
import { asSession, authFakeState, loginAs, setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const ORDER: Role[] = ["viewer", "member", "maintainer", "admin"];
const names = Object.keys(UI_ACTIONS) as UiAction[];

describe("UI-Aktionen aus ROUTE_ACCESS", () => {
  it("GET /api/me liefert je Rolle genau die Aktionen und nötigen Rollen aus ROUTE_ACCESS", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol", "mia"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, {
      ada: { subject: "1", login: "ada" },
      bob: { subject: "2", login: "bob" },
      carol: { subject: "3", login: "carol" },
      mia: { subject: "4", login: "mia" },
    });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    const viewer = (await loginAs(h, "carol")).json;
    const maintainer = (await loginAs(h, "mia")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    await h.quine.storage.auth?.users.update(maintainer.user.id, { role: "maintainer" as never }); // nur ein Server-Typ
    const tokens: Record<Role, string> = { admin: admin.sessionToken, maintainer: maintainer.sessionToken, member: member.sessionToken, viewer: viewer.sessionToken };
    for (const role of ORDER) {
      const me = (await asSession(h, tokens[role])<{ role: string; actions: Record<string, boolean>; requiredRoles: Record<string, string> }>("GET", "/api/me")).json;
      expect(me.role).toBe(role);
      expect(Object.keys(me.actions).sort()).toEqual([...names].sort());
      for (const name of names) {
        const accesses = UI_ACTIONS[name].map((r) => ROUTE_ACCESS[r]!);
        expect(me.actions[name], `${name} für ${role}`).toBe(accesses.every((a) => roleAllows(role, a)));
        const highest = accesses.map((a) => ORDER.indexOf(a as Role)).reduce((a, b) => Math.max(a, b));
        expect(me.requiredRoles[name]).toBe(ORDER[highest]);
      }
    }
    const memberActions = ["analyzeProject", "createTask", "decideProposal", "answerQuestions", "cancelTask", "retryTask", "startTask", "pauseTask", "archiveTask", "requestChanges"];
    const expected = { viewer: [], member: memberActions, maintainer: [...memberActions, "configureAutomations", "decidePlan", "ignoreDependency", "manageMembers", "configureNotifications", "viewAudit", "mergePullRequest"], admin: names };
    for (const role of ORDER) expect(names.filter((n) => uiActions(role).actions[n]).sort()).toEqual([...expected[role]].sort());
  });

  it("ohne auth-Plugin sind alle Aktionen erlaubt und die Felder vorhanden", async () => {
    const h = await setup();
    const me = (await h.api<{ actions: Record<string, boolean>; requiredRoles: Record<string, string> }>("GET", "/api/me")).json;
    expect(Object.keys(me.actions).sort()).toEqual([...names].sort());
    expect(Object.values(me.actions).every((v) => v === true)).toBe(true);
    expect(Object.keys(me.requiredRoles).sort()).toEqual([...names].sort());
    expect(Object.values(uiActions(undefined).actions).every(Boolean)).toBe(true);
  });

  it("Vollständigkeit: jede mutierende Route gehört zu einer Aktion oder zur Ausnahmeliste", async () => {
    const mapped = Object.values(UI_ACTIONS).flat() as string[];
    const exceptions = Object.keys(UI_ACTION_EXCEPTIONS);
    expect(mapped.filter((r) => exceptions.includes(r))).toEqual([]);
    expect(new Set(mapped).size).toBe(mapped.length);
    for (const r of [...mapped, ...exceptions]) expect(r in ROUTE_ACCESS, r).toBe(true);
    const mutating = Object.keys(ROUTE_ACCESS).filter((k) => !k.startsWith("GET "));
    expect(mutating.filter((k) => !mapped.includes(k) && !exceptions.includes(k))).toEqual([]);
    expect(UI_ACTIONS.manageUsers).toContain("GET /api/users");
    expect(UI_ACTIONS.manageProjects).toContain("PATCH /api/projects/:id/settings");
    expect(UI_ACTIONS.transferData).toEqual(["POST /api/export", "POST /api/import/preview", "POST /api/import"]);
    for (const route of UI_ACTIONS.transferData) expect(ROUTE_ACCESS[route]).toBe("admin");
  });
});
