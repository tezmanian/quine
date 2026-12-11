import { describe, expect, it, vi } from "vitest";
import { effectiveRole } from "../src/roles.js";
import { roleSetup } from "./roles-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

interface Entry {
  userId: string;
  userName: string;
  from: string | null;
  to: string | null;
  by: string;
  byId: string;
  at: string;
}

describe("effectiveRole", () => {
  const user = (role: "viewer" | "member" | "maintainer" | "admin", extra: { tokenMax?: "viewer" | "member" | "maintainer" | "admin" } = {}) => ({ id: "u", role, ...extra });
  it("Projektrolle geht vor der globalen, nach oben und nach unten", () => {
    expect(effectiveRole(user("viewer"), "maintainer")).toBe("maintainer");
    expect(effectiveRole(user("member"), "viewer")).toBe("viewer");
    expect(effectiveRole(user("member"), undefined)).toBe("member");
    expect(effectiveRole(user("member"), "none")).toBe("none");
  });
  it("Admin ist immer Admin, auch mit Projektrolle none oder viewer", () => {
    expect(effectiveRole(user("admin"), "none")).toBe("admin");
    expect(effectiveRole(user("admin"), "viewer")).toBe("admin");
  });
  it("die Höchstrolle eines Tokens begrenzt das Ergebnis, none bleibt none", () => {
    expect(effectiveRole({ id: "u", role: "member", userRole: "maintainer", tokenMax: "member" }, undefined)).toBe("member");
    expect(effectiveRole({ id: "u", role: "viewer", userRole: "viewer", tokenMax: "viewer" }, "maintainer")).toBe("viewer");
    expect(effectiveRole({ id: "u", role: "admin", userRole: "admin", tokenMax: "member" }, "none")).toBe("member");
    expect(effectiveRole({ id: "u", role: "member", userRole: "member", tokenMax: "admin" }, "none")).toBe("none");
  });
});

describe("Projektrollen über die API", () => {
  it("nach oben: ein viewer wird in einem Projekt maintainer (Plan freigeben), im anderen bleibt er viewer", async () => {
    const r = await roleSetup();
    const a = await r.h.project({ name: "A" });
    const b = await r.h.project({ name: "B" });
    const task = await r.h.task(a.id, { title: "x" });
    const { plan } = await r.h.planned(task.id);
    expect(plan).toBeDefined();
    expect((await r.as.viewer("POST", `/api/plans/${plan?.id}/approve`, {})).status).toBe(403);
    expect((await r.as.viewer("POST", "/api/tasks", { projectId: a.id, title: "y" })).status).toBe(403);

    const set = await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.viewer}`, { role: "maintainer" });
    expect(set.status).toBe(200);
    expect(set.json).toMatchObject({ userId: r.ids.viewer, globalRole: "viewer", projectRole: "maintainer", effectiveRole: "maintainer" });

    expect((await r.as.viewer("POST", "/api/tasks", { projectId: a.id, title: "y" })).status).toBe(201);
    expect((await r.as.viewer("POST", "/api/tasks", { projectId: b.id, title: "y" })).status).toBe(403);
    expect((await r.as.viewer("POST", `/api/plans/${plan?.id}/approve`, {})).status).toBe(200);
    // GET /api/me nennt die Rolle je Projekt
    const me = (await r.as.viewer<{ role: string; projects: Record<string, { role: string; rights: string[] }>; globalRights: string[] }>("GET", "/api/me")).json;
    expect(me.role).toBe("viewer");
    expect(me.projects[a.id]?.role).toBe("maintainer");
    expect(me.projects[a.id]?.rights).toContain("plan.approve");
    expect(me.projects[b.id]?.role).toBe("viewer");
    expect(me.projects[b.id]?.rights).not.toContain("task.create");
    expect(me.globalRights).not.toContain("users.manage");
  });

  it("Warteschlange: Projekt mit Rolle none fehlt in running/waiting; Admin sieht alles", async () => {
    const r = await roleSetup();
    const a = await r.h.project({ name: "A" });
    const b = await r.h.project({ name: "B" });
    const ta = await r.h.task(a.id, { title: "in A" });
    const tb = await r.h.task(b.id, { title: "in B" });
    expect((await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    type Q = { running: { taskId: string }[]; waiting: { taskId: string }[] };
    const ids = (q: Q): string[] => [...q.running, ...q.waiting].map((e) => e.taskId);
    const asMember = await r.as.member<Q>("GET", "/api/queue");
    expect(asMember.status).toBe(200);
    expect(ids(asMember.json)).not.toContain(ta.id);
    expect(ids(asMember.json)).toContain(tb.id);
    const asAdmin = (await r.as.admin<Q>("GET", "/api/queue")).json;
    expect(ids(asAdmin)).toEqual(expect.arrayContaining([ta.id, tb.id]));
  });

  it("nach unten: ein member wird in einem Projekt viewer und darf dort nichts mehr ändern", async () => {
    const r = await roleSetup();
    const a = await r.h.project({ name: "A" });
    const b = await r.h.project({ name: "B" });
    const task = await r.h.task(a.id, { title: "x" });
    expect((await r.as.member("POST", `/api/tasks/${task.id}/pause`)).status).toBe(200);
    expect((await r.as.member("POST", `/api/tasks/${task.id}/resume`)).status).toBe(200);
    expect((await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.member}`, { role: "viewer" })).status).toBe(200);
    expect((await r.as.member("POST", `/api/tasks/${task.id}/pause`)).status).toBe(403);
    expect((await r.as.member("POST", "/api/tasks", { projectId: a.id, title: "z" })).status).toBe(403);
    expect((await r.as.member("GET", `/api/tasks/${task.id}`)).status).toBe(200);
    expect((await r.as.member("POST", "/api/tasks", { projectId: b.id, title: "z" })).status).toBe(201);
    // entfernen: es gilt wieder die globale Rolle
    expect((await r.as.admin("DELETE", `/api/projects/${a.id}/members/${r.ids.member}`)).status).toBe(204);
    expect((await r.as.member("POST", "/api/tasks", { projectId: a.id, title: "z" })).status).toBe(201);
  });

  it("ein Admin bleibt Admin; für Admin-Benutzer gibt es keine Projektrolle (409)", async () => {
    const r = await roleSetup();
    const a = await r.h.project();
    for (const call of [r.as.admin, r.as.maintainer]) {
      const res = await call("PUT", `/api/projects/${a.id}/members/${r.ids.admin}`, { role: "none" });
      expect(res.status).toBe(409);
    }
    expect((await r.as.admin("GET", `/api/projects/${a.id}`)).status).toBe(200);
    expect((await r.as.admin("PATCH", `/api/projects/${a.id}`, { name: "neu" })).status).toBe(200);
  });

  it("ein Maintainer vergibt höchstens maintainer, ein Admin alles; viewer und member verwalten nichts", async () => {
    const r = await roleSetup();
    const a = await r.h.project();
    const url = (id: string): string => `/api/projects/${a.id}/members/${id}`;
    for (const role of ["viewer", "member"] as const) {
      expect((await r.as[role]("GET", `/api/projects/${a.id}/members`)).status).toBe(403);
      expect((await r.as[role]("PUT", url(r.ids.viewer), { role: "viewer" })).status).toBe(403);
      expect((await r.as[role]("DELETE", url(r.ids.viewer))).status).toBe(403);
      expect((await r.as[role]("GET", `/api/projects/${a.id}/members/history`)).status).toBe(403);
    }
    const maintainer = await r.as.maintainer("PUT", url(r.ids.viewer), { role: "admin" });
    expect(maintainer.status).toBe(403);
    expect(maintainer.json).toMatchObject({ error: { code: "role_too_high" } });
    expect((await r.as.maintainer("PUT", url(r.ids.viewer), { role: "maintainer" })).status).toBe(200);
    expect((await r.as.maintainer("PUT", url(r.ids.viewer), { role: "member" })).status).toBe(200);
    expect((await r.as.admin("PUT", url(r.ids.viewer), { role: "admin" })).status).toBe(200);
    expect((await r.as.admin("PUT", url(r.ids.viewer), { role: "kaputt" })).status).toBe(400);
  });

  it("der Verlauf hält wer, wann und alt → neu fest, neueste zuerst", async () => {
    const r = await roleSetup();
    const a = await r.h.project();
    const url = `/api/projects/${a.id}/members/${r.ids.viewer}`;
    await r.as.admin("PUT", url, { role: "member" });
    await r.as.maintainer("PUT", url, { role: "none" });
    await r.as.maintainer("PUT", url, { role: "none" }); // keine Änderung: kein Eintrag
    await r.as.admin("DELETE", url);
    const history = (await r.as.maintainer<{ entries: Entry[] }>("GET", `/api/projects/${a.id}/members/history`)).json.entries;
    expect(history.map((e) => [e.from, e.to, e.byId])).toEqual([
      ["none", null, r.ids.admin],
      ["member", "none", r.ids.maintainer],
      [null, "member", r.ids.admin],
    ]);
    expect(history[0]).toMatchObject({ userId: r.ids.viewer, userName: expect.any(String), by: expect.any(String), at: expect.stringMatching(/^\d{4}-/) });
    const members = (await r.as.maintainer<{ members: { userId: string; projectRole: string | null }[] }>("GET", `/api/projects/${a.id}/members`)).json.members;
    expect(members.find((m) => m.userId === r.ids.viewer)?.projectRole).toBeNull();
  });

  it("die Projektrollen überstehen einen Neustart (Datei im Datenordner)", async () => {
    const r = await roleSetup();
    const a = await r.h.project();
    await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.viewer}`, { role: "member" });
    const { ProjectRoleStore } = await import("../src/project-roles.js");
    const again = new ProjectRoleStore({ dataDir: r.h.dataDir, log: r.h.quine.log, now: () => new Date() });
    await again.load();
    expect(again.roleOf(r.ids.viewer, a.id)).toBe("member");
    expect(again.history(a.id)).toHaveLength(1);
  });

  it("unbekannte Projekte und Benutzer sind 404", async () => {
    const r = await roleSetup();
    const a = await r.h.project();
    expect((await r.as.admin("PUT", `/api/projects/${a.id}/members/gibt-es-nicht`, { role: "viewer" })).status).toBe(404);
    expect((await r.as.admin("GET", "/api/projects/gibt-es-nicht/members")).status).toBe(404);
  });
});
