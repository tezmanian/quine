import { describe, expect, it, vi } from "vitest";
import type { UserRole } from "@quine/plugin-sdk";
import { createApp } from "../src/app.js";
import { ROUTE_ACCESS, accessFor, hasAccessRule, roleAllows } from "../src/roles.js";
import { asSession, authFakeState, loginAs, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

/** Alle Routen, die eine Rolle brauchen: alles unter /api (nicht /health, /events, /worker/*). */
function apiRoutes(h: Harness): { method: string; path: string }[] {
  const seen = new Set<string>();
  const result: { method: string; path: string }[] = [];
  for (const r of createApp(h.quine).routes) {
    if (r.method === "ALL" || !r.path.startsWith("/api/")) continue;
    const key = `${r.method} ${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push({ method: r.method, path: r.path });
  }
  return result;
}

/** Konkrete URL zu einem Routenmuster. */
const concrete = (path: string): string => path.replace(/:[A-Za-z]+/g, "x").replace(/\*/, "x/config");

async function snapshot(h: Harness): Promise<string> {
  const q = h.quine.storage;
  return JSON.stringify({
    projects: await q.projects.list(),
    tasks: await q.tasks.list(),
    plans: await q.plans.list(),
    runs: await q.runs.list(),
    users: await q.auth?.users.list(),
  });
}

async function withRoles(): Promise<{ h: Harness; tokens: Record<UserRole, string> }> {
  const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
  Object.assign(authFakeState().accounts, {
    ada: { subject: "1", login: "ada" },
    bob: { subject: "2", login: "bob" },
    carol: { subject: "3", login: "carol" },
  });
  const admin = (await loginAs(h, "ada")).json;
  const member = (await loginAs(h, "bob")).json;
  const viewer = (await loginAs(h, "carol")).json;
  await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
  expect((await h.quine.storage.auth?.users.get(viewer.user.id))?.role).toBe("viewer");
  return { h, tokens: { admin: admin.sessionToken, member: member.sessionToken, viewer: viewer.sessionToken } };
}

describe("Rollenzuordnung", () => {
  it("jede registrierte Route steht in der Zuordnung (neue Routen ohne Eintrag lassen den Test scheitern)", async () => {
    const { h } = await withRoles();
    const missing = apiRoutes(h).filter((r) => !hasAccessRule(r.method, r.path));
    expect(missing).toEqual([]);
    expect(apiRoutes(h).length).toBeGreaterThan(30);
  });

  it("die Zuordnung enthält keine Routen, die es nicht gibt", async () => {
    const { h } = await withRoles();
    const real = new Set(apiRoutes(h).map((r) => `${r.method} ${r.path}`));
    expect(Object.keys(ROUTE_ACCESS).filter((k) => !real.has(k))).toEqual([]);
  });

  it("Standardregel: eine unbekannte Route verlangt admin", () => {
    expect(accessFor("GET", "/api/gibt-es-nicht")).toBe("admin");
    expect(accessFor("DELETE", "/api/projects/x")).toBe("admin");
    expect(accessFor("get", "/api/tasks/abc/")).toBe("viewer");
    expect(accessFor("GET", "/api/plugins/@quine%2Fplugin-x/config")).toBe("viewer");
    expect(accessFor("PUT", "/api/plugins/@quine/plugin-x/config")).toBe("admin");
  });

  it("die Tabelle aus Entscheidung 0017", () => {
    const expectAccess = (method: string, path: string, role: UserRole): void => expect([method, path, accessFor(method, path)]).toEqual([method, path, role]);
    for (const p of ["/api/projects", "/api/tasks", "/api/plans", "/api/runs", "/api/runs/x/events", "/api/tasks/x/runs"]) expectAccess("GET", p, "viewer");
    expectAccess("GET", "/api/users", "admin");
    for (const p of ["/api/tasks", "/api/tasks/x/cancel", "/api/tasks/x/request-changes", "/api/tasks/x/retry", "/api/tasks/x/start", "/api/tasks/x/pause", "/api/tasks/x/resume", "/api/tasks/x/ignore-dependency", "/api/plans/x/approve", "/api/plans/x/reject"]) {
      expectAccess("POST", p, "member");
    }
    expectAccess("POST", "/api/projects", "admin");
    expectAccess("PATCH", "/api/projects/x", "admin");
    expectAccess("PATCH", "/api/settings", "admin");
    expectAccess("PATCH", "/api/projects/x/settings", "admin");
    expectAccess("GET", "/api/projects/x/settings", "viewer");
    expectAccess("PUT", "/api/plugins/x/config", "admin");
    expectAccess("DELETE", "/api/runs/x/patch", "admin");
    expectAccess("PATCH", "/api/users/x", "admin");
    // auth-local (Entscheidung 0023)
    expectAccess("POST", "/api/users", "admin");
    expectAccess("POST", "/api/users/x/password-reset", "admin");
    expectAccess("POST", "/api/auth/local/password", "viewer");
    for (const key of ["POST /api/users", "POST /api/users/:id/password-reset"]) expect(ROUTE_ACCESS[key]).toBe("admin");
    expect(ROUTE_ACCESS["POST /api/auth/local/password"]).toBe("viewer");
    for (const p of ["/api/export", "/api/import/preview", "/api/import"]) expectAccess("POST", p, "admin");
    expect(roleAllows("viewer", "member")).toBe(false);
    expect(roleAllows("admin", "member")).toBe(true);
    expect(roleAllows("viewer", "public")).toBe(true);
  });
});

describe("Rollen je Route", () => {
  it("ohne Sitzung: 401 (kein UI-Token) bzw. nur UI-Token = admin; eine ungültige Sitzung ist immer 401", async () => {
    const { h } = await withRoles();
    const before = await snapshot(h);
    for (const { method, path } of apiRoutes(h)) {
      const url = concrete(path);
      const body = method === "GET" ? undefined : {};
      const noBearer = await h.request(method, url, body);
      expect([method, path, "ohne alles", noBearer.status]).toEqual([method, path, "ohne alles", 401]);
      const invalid = await asSession(h, "ungueltig")(method, url, body);
      const expected = ROUTE_ACCESS[`${method} ${path}`] === "public" ? undefined : 401;
      if (expected !== undefined) expect([method, path, "ungültige Sitzung", invalid.status]).toEqual([method, path, "ungültige Sitzung", 401]);
    }
    expect(await snapshot(h)).toBe(before);
  });

  it("viewer, member, admin: genau die Tabelle gilt; abgewiesene Aufrufe ändern nichts", async () => {
    const { h, tokens } = await withRoles();
    for (const role of ["viewer", "member", "admin"] as const) {
      const call = asSession(h, tokens[role]);
      for (const { method, path } of apiRoutes(h)) {
        if (method === "POST" && path === "/api/auth/logout") continue; // beendet die Sitzung, eigener Test
        const access = ROUTE_ACCESS[`${method} ${path}`];
        const allowed = access !== undefined && roleAllows(role, access);
        const before = await snapshot(h);
        const r = await call(method, concrete(path), method === "GET" ? undefined : {});
        const label = `${role} ${method} ${path}`;
        if (allowed) expect([label, r.status === 401 || r.status === 403]).toEqual([label, false]);
        else {
          expect([label, r.status]).toEqual([label, 403]);
          expect([label, await snapshot(h)]).toEqual([label, before]);
          expect(r.json).toMatchObject({ error: { code: "forbidden" } });
        }
      }
    }
  });

  it("nur das UI-Token (system) darf alles, was admin darf", async () => {
    const { h } = await withRoles();
    const call = asSession(h, undefined);
    for (const { method, path } of apiRoutes(h)) {
      const r = await call(method, concrete(path), method === "GET" ? undefined : {});
      expect([method, path, r.status === 401 || r.status === 403]).toEqual([method, path, false]);
    }
  });

  it("eine unbekannte Route: ohne Sitzung 401, viewer und member 403, admin 404", async () => {
    const { h, tokens } = await withRoles();
    expect((await h.request("GET", "/api/gibt-es-nicht")).status).toBe(401);
    expect((await asSession(h, tokens.viewer)("GET", "/api/gibt-es-nicht")).status).toBe(403);
    expect((await asSession(h, tokens.member)("POST", "/api/gibt-es-nicht", {})).status).toBe(403);
    expect((await asSession(h, tokens.admin)("GET", "/api/gibt-es-nicht")).status).toBe(404);
  });

  it("abmelden geht mit jeder Rolle und beendet nur die eigene Sitzung", async () => {
    const { h, tokens } = await withRoles();
    for (const role of ["viewer", "member"] as const) {
      expect((await asSession(h, tokens[role])("POST", "/api/auth/logout")).status).toBe(204);
      expect((await asSession(h, tokens[role])("GET", "/api/me")).status).toBe(401);
    }
    expect((await asSession(h, tokens.admin)("GET", "/api/me")).status).toBe(200);
  });

  it("das Log eines Laufs darf schon ein viewer laden; ohne Sitzung 401", async () => {
    const { h, tokens } = await withRoles();
    expect(ROUTE_ACCESS["GET /api/runs/:id/log"]).toBe("viewer");
    expect((await asSession(h, tokens.viewer)("GET", "/api/runs/gibt-es-nicht/log")).status).toBe(404);
    expect((await asSession(h, "ungueltig")("GET", "/api/runs/x/log")).status).toBe(401);
  });

  it("ein member legt Aufgaben an und entscheidet Pläne; ein viewer darf nur ansehen", async () => {
    const { h, tokens } = await withRoles();
    const project = await h.project();
    const member = asSession(h, tokens.member);
    const viewer = asSession(h, tokens.viewer);
    expect((await viewer("GET", `/api/projects/${project.id}`)).status).toBe(200);
    expect((await viewer("POST", "/api/tasks", { projectId: project.id, title: "x" })).status).toBe(403);
    expect((await member("POST", "/api/tasks", { projectId: project.id, title: "x" })).status).toBe(201);
    expect((await member("POST", "/api/projects", { name: "p", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" })).status).toBe(403);
  });
});

type TaskPaused = { paused?: { at: string; by: string } };

describe("Rollen: Aufgabe pausieren", () => {
  it("viewer 403 (nichts ändert sich), member und admin dürfen pausieren und fortsetzen", async () => {
    const { h, tokens } = await withRoles();
    const project = await h.project();
    const task = await h.task(project.id, { title: "pausierbar" });
    const viewer = asSession(h, tokens.viewer);
    for (const action of ["pause", "resume"]) {
      const r = await viewer("POST", `/api/tasks/${task.id}/${action}`);
      expect(r.status).toBe(403);
      expect(r.json).toMatchObject({ error: { code: "forbidden" } });
    }
    expect(h.quine.taskPauses.isPaused(task.id)).toBe(false);
    for (const role of ["member", "admin"] as const) {
      const call = asSession(h, tokens[role]);
      const paused = await call<TaskPaused>("POST", `/api/tasks/${task.id}/pause`);
      expect(paused.status).toBe(200);
      expect(paused.json.paused).toBeDefined();
      expect(h.quine.taskPauses.isPaused(task.id)).toBe(true);
      // Ein viewer darf die Pause nicht aufheben.
      expect((await viewer("POST", `/api/tasks/${task.id}/resume`)).status).toBe(403);
      expect(h.quine.taskPauses.isPaused(task.id)).toBe(true);
      const resumed = await call<TaskPaused>("POST", `/api/tasks/${task.id}/resume`);
      expect(resumed.status).toBe(200);
      expect(resumed.json.paused).toBeUndefined();
    }
  });
});

describe("Rollen: Aufgabe archivieren", () => {
  it("viewer 403 (nichts ändert sich), member und admin dürfen archivieren und zurückholen", async () => {
    const { h, tokens } = await withRoles();
    const project = await h.project();
    const task = await h.task(project.id, { title: "archivierbar" });
    const viewer = asSession(h, tokens.viewer);
    for (const path of [`/api/tasks/${task.id}/archive`, `/api/tasks/${task.id}/unarchive`, "/api/tasks/archive", "/api/tasks/unarchive"]) {
      const res = await viewer("POST", path, { ids: [task.id] });
      expect(res.status).toBe(403);
    }
    expect(h.quine.taskArchive.get(task.id)).toBeUndefined();
    for (const role of ["member", "admin"] as const) {
      const call = asSession(h, tokens[role]);
      expect((await call("POST", `/api/tasks/${task.id}/archive`)).status).toBe(200);
      expect(h.quine.taskArchive.get(task.id)?.state).toBe("archived");
      expect((await viewer("POST", `/api/tasks/${task.id}/unarchive`)).status).toBe(403);
      expect((await call("POST", "/api/tasks/unarchive", { ids: [task.id] })).status).toBe(200);
      expect(h.quine.taskArchive.get(task.id)?.state).toBe("restored");
    }
  });
});
