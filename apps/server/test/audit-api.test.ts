import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AuditEntry, AuditPage } from "../src/audit-log.js";
import { createApp } from "../src/app.js";
import { setup } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

/** Antwort als Text (die Abkürzungen des Harness lesen JSON) */
async function raw(r: Awaited<ReturnType<typeof roleSetup>>, who: "admin" | "maintainer" | "member" | "viewer", path: string): Promise<{ status: number; text: string; res: Response }> {
  const res = await createApp(r.h.quine).request(path, { headers: { authorization: `Bearer ${r.h.quine.config.uiToken}`, "x-quine-session": r.sessions[who] } });
  return { status: res.status, text: await res.text(), res };
}

const all = async (h: { quine: { audit: { list: (f: object, o?: { limit?: number }) => Promise<AuditPage> } } }): Promise<AuditEntry[]> => (await h.quine.audit.list({}, { limit: 500 })).entries;

describe("Audit-Log: schreibende Routen", () => {
  it("eine schreibende Route erzeugt einen Eintrag mit Akteur, Aktion, Ziel, Projekt und Ergebnis; GET erzeugt keinen", async () => {
    const r = await roleSetup();
    const project = await r.h.project({ name: "A" });
    const task = await r.h.task(project.id, { title: "x" });
    const before = (await all(r.h)).length;
    expect((await r.as.admin("GET", `/api/tasks/${task.id}`)).status).toBe(200);
    expect((await all(r.h)).length).toBe(before);
    expect((await r.as.admin("POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
    const entries = await all(r.h);
    expect(entries.length).toBe(before + 1);
    expect(entries[0]).toMatchObject({ actor: { kind: "user", id: r.ids.admin }, action: "task.cancel", projectId: project.id, target: { type: "task", id: task.id }, result: "ok", status: 200 });
  });

  it("403 und 404 werden als „denied“ protokolliert, andere Fehler als „failed“", async () => {
    const r = await roleSetup();
    const project = await r.h.project({ name: "A" });
    const task = await r.h.task(project.id, { title: "x" });
    const forbidden = await r.as.viewer("POST", `/api/tasks/${task.id}/cancel`, {});
    expect(forbidden.status).toBe(403);
    await r.as.admin("PUT", `/api/projects/${project.id}/members/${r.ids.member}`, { role: "none" });
    expect((await r.as.member("POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(404); // ohne Zugang ist das Projekt unsichtbar
    expect((await r.as.admin("POST", "/api/tasks/gibt-es-nicht/cancel", {})).status).toBe(404);
    expect((await r.as.admin("POST", "/api/tasks", { projectId: project.id })).status).toBe(400);
    const entries = await all(r.h);
    const byResult = (result: string): AuditEntry[] => entries.filter((e) => e.result === result);
    expect(byResult("denied").map((e) => [e.actor.id, e.action])).toEqual(expect.arrayContaining([[r.ids.viewer, "task.cancel"], [r.ids.admin, "task.cancel"]]));
    expect(byResult("denied").map((e) => e.status)).toEqual(expect.arrayContaining([403, 404]));
    expect(byResult("failed")).toEqual([expect.objectContaining({ actor: expect.objectContaining({ id: r.ids.admin }), action: "task.create", status: 400 })]);
  });

  it("ohne auth-Plugin ist der Akteur system", async () => {
    const h = await setup();
    const project = await h.project({ name: "A" });
    const task = await h.task(project.id, { title: "x" });
    await h.api("POST", `/api/tasks/${task.id}/cancel`, {});
    const entry = (await all(h))[0];
    expect(entry).toMatchObject({ actor: { kind: "system", id: "system", name: "system" }, action: "task.cancel", result: "ok" });
  });

  it("Aufgabe und Projekt anlegen: Ziel ist die neue ID", async () => {
    const r = await roleSetup();
    const created = await r.as.admin<{ id: string }>("POST", "/api/projects", { name: "P", repoUrl: "https://example.test/p.git", scmPlugin: "@quine/plugin-scm-fake" });
    expect(created.status).toBe(201);
    const entries = await all(r.h);
    expect(entries[0]).toMatchObject({ action: "project.create", target: { type: "project", id: created.json.id }, projectId: created.json.id });
  });

  it("Token anlegen: Token-ID statt Token, nie das Token selbst; Anmeldung und Abmeldung stehen nicht im Log", async () => {
    const r = await roleSetup();
    const created = await r.as.member<{ token: string; info: { id: string } }>("POST", "/api/api-tokens", { name: "Claude", role: "viewer", expiresInDays: 30 });
    expect(created.status).toBe(201);
    await r.h.quine.audit.flush();
    const entries = await all(r.h);
    expect(entries.map((e) => e.action)).not.toContain("auth.logout");
    expect(entries[0]).toMatchObject({ action: "token.create", target: { type: "token", id: created.json.info.id }, detail: "Höchstrolle viewer" });
    const dir = join(r.h.dataDir, "audit");
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8")).not.toContain(created.json.token);
    const revoked = await r.as.member("DELETE", `/api/api-tokens/${created.json.info.id}`);
    expect(revoked.status).toBe(204);
    expect((await all(r.h))[0]).toMatchObject({ action: "token.revoke", target: { type: "token", id: created.json.info.id } });
    await r.as.member("POST", "/api/auth/logout");
    expect((await all(r.h)).map((e) => e.action)).not.toContain("auth.logout");
    expect((await all(r.h))[0]?.action).toBe("token.revoke");
  });

  it("Einstellungen: nur Schlüssel im Detail, nie Werte", async () => {
    const r = await roleSetup();
    const res = await r.as.admin("PATCH", "/api/settings", { "runs.retentionDays": 77 });
    expect(res.status).toBe(200);
    const entry = (await all(r.h))[0];
    expect(entry).toMatchObject({ action: "settings.update", target: { type: "settings", id: "global" } });
    expect(entry?.projectId).toBeUndefined();
    expect(entry?.detail).toContain("runs.retentionDays");
    expect(entry?.detail).not.toContain("77");
  });

  it("Geheimnis schreiben: Aktion secret.write mit Scope und Name, nie der Wert", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: "ab".repeat(32) } });
    const project = await h.project({ name: "A" });
    const value = "ghp_supergeheimerwert1234567890abc";
    expect((await h.api("PUT", `/api/secrets/${project.id}/gh-token`, { value })).status).toBe(200);
    await h.quine.audit.flush();
    const entry = (await all(h))[0];
    expect(entry).toMatchObject({ action: "secret.write", target: { type: "secret", id: `${project.id}/gh-token` }, result: "ok" });
    const dir = join(h.dataDir, "audit");
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8")).not.toContain(value);
  });

  it("Ausfall des Audit-Schreibens lässt die Anfrage nicht scheitern", async () => {
    const r = await roleSetup();
    const project = await r.h.project({ name: "A" });
    const task = await r.h.task(project.id, { title: "x" });
    // Ordner unbrauchbar: Schreiben schlägt fehl, die Anfrage nicht
    rmSync(join(r.h.dataDir, "audit"), { recursive: true, force: true });
    writeFileSync(join(r.h.dataDir, "audit"), "Datei statt Ordner");
    expect((await r.as.admin("POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
    // und auch, wenn record selbst wirft
    const spy = vi.spyOn(r.h.quine.audit, "record").mockRejectedValue(new Error("kaputt"));
    expect((await r.as.admin("POST", `/api/tasks/${task.id}/retry`, {})).status).toBeLessThan(500);
    spy.mockRestore();
  });
});

describe("Audit-Log: Lesen, Rechte und Export", () => {
  async function seeded() {
    const r = await roleSetup();
    const a = await r.h.project({ name: "A" });
    const b = await r.h.project({ name: "B" });
    const ta = await r.h.task(a.id, { title: "a" });
    const tb = await r.h.task(b.id, { title: "b" });
    await r.as.admin("POST", `/api/tasks/${ta.id}/cancel`, {});
    await r.as.admin("POST", `/api/tasks/${tb.id}/cancel`, {});
    await r.as.admin("PATCH", "/api/settings", { "runs.retentionDays": 70 });
    return { r, a, b };
  }

  it("Viewer und Member ohne Projektrolle: 403 (Seite und Export)", async () => {
    const { r } = await seeded();
    for (const who of ["viewer", "member"] as const) {
      expect((await r.as[who]("GET", "/api/audit")).status).toBe(403);
      expect((await r.as[who]("GET", "/api/audit/export")).status).toBe(403);
    }
  });

  it("Admin sieht alles, auch Einträge ohne Projekt; Filter nach Aktion, Projekt und Person", async () => {
    const { r, a } = await seeded();
    const page = (await r.as.admin<AuditPage>("GET", "/api/audit")).json;
    expect(page.entries.map((e) => e.action)).toEqual(expect.arrayContaining(["task.cancel", "settings.update"]));
    const byProject = (await r.as.admin<AuditPage>("GET", `/api/audit?projectId=${a.id}`)).json;
    expect(byProject.entries.length).toBeGreaterThan(0);
    expect(byProject.entries.every((e) => e.projectId === a.id)).toBe(true);
    expect((await r.as.admin<AuditPage>("GET", "/api/audit?action=settings")).json.entries.map((e) => e.action)).toEqual(["settings.update"]);
    expect((await r.as.admin<AuditPage>("GET", `/api/audit?actor=${r.ids.admin}&action=task.cancel`)).json.entries).toHaveLength(2);
    expect((await r.as.admin<AuditPage>("GET", "/api/audit?from=2999-01-01")).json.entries).toEqual([]);
    expect((await r.as.admin("GET", "/api/audit?from=kein-datum")).status).toBe(400);
    expect((await r.as.admin("GET", "/api/audit?result=egal")).status).toBe(400);
    const small = (await r.as.admin<AuditPage>("GET", "/api/audit?limit=2")).json;
    expect(small.entries).toHaveLength(2);
    expect(small.next).toBeDefined();
    expect((await r.as.admin<AuditPage>("GET", `/api/audit?limit=500&cursor=${small.next}`)).json.entries.length).toBeGreaterThan(0);
  });

  it("Maintainer nur im Projekt: sieht nur Einträge dieses Projekts, keine globalen und keine fremden", async () => {
    const { r, a, b } = await seeded();
    // carol ist global viewer, in A Maintainer; in B nur viewer
    expect((await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.viewer}`, { role: "maintainer" })).status).toBe(200);
    expect((await r.as.admin("PUT", `/api/projects/${b.id}/members/${r.ids.viewer}`, { role: "viewer" })).status).toBe(200);
    const page = (await r.as.viewer<AuditPage>("GET", "/api/audit")).json;
    expect(page.entries.length).toBeGreaterThan(0);
    expect(new Set(page.entries.map((e) => e.projectId))).toEqual(new Set([a.id]));
    expect(page.entries.map((e) => e.action)).not.toContain("settings.update");
    // fremdes Projekt ausdrücklich gefragt: leer, kein Leck
    expect((await r.as.viewer<AuditPage>("GET", `/api/audit?projectId=${b.id}`)).json.entries).toEqual([]);
    const csv = await raw(r, "viewer", "/api/audit/export");
    expect(csv.status).toBe(200);
    const text = csv.text;
    expect(text).toContain(a.id);
    expect(text).not.toContain(b.id);
    expect(text).not.toContain("settings.update");
  });

  it("Projektrolle none oder viewer: kein Zugriff; später entzogene Rolle blendet die Einträge wieder aus", async () => {
    const { r, a } = await seeded();
    await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.viewer}`, { role: "maintainer" });
    expect((await r.as.viewer<AuditPage>("GET", "/api/audit")).json.entries.length).toBeGreaterThan(0);
    for (const role of ["viewer", "none"]) {
      await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.viewer}`, { role });
      expect((await r.as.viewer("GET", "/api/audit")).status).toBe(403);
    }
    // globaler Maintainer mit Projektrolle viewer in A: A bleibt verborgen
    await r.as.admin("PUT", `/api/projects/${a.id}/members/${r.ids.maintainer}`, { role: "viewer" });
    const mia = (await r.as.maintainer<AuditPage>("GET", "/api/audit")).json;
    expect(mia.entries.some((e) => e.projectId === a.id)).toBe(false);
    expect(mia.entries.some((e) => e.projectId !== undefined)).toBe(true);
    expect(mia.entries.some((e) => e.projectId === undefined)).toBe(false);
  });

  it("CSV-Export: Kopfzeilen, gleiche Filter, der Export selbst wird protokolliert", async () => {
    const { r } = await seeded();
    const res = await raw(r, "admin", "/api/audit/export?action=task");
    expect(res.status).toBe(200);
    expect(res.res.headers.get("content-type")).toContain("text/csv");
    expect(res.res.headers.get("content-disposition")).toMatch(/^attachment; filename="audit-log-\d{4}-\d{2}-\d{2}\.csv"$/);
    const text = res.text;
    const lines = text.trim().split("\r\n"); // text() entfernt das BOM (csv-Test prüft es)
    expect(lines[0]).toBe("Zeit,Akteur-Art,Akteur,Aktion,Projekt,Ziel-Art,Ziel,Ergebnis,Detail");
    expect(lines.slice(1).every((l) => l.includes("task."))).toBe(true);
    const entries = await all(r.h);
    expect(entries[0]).toMatchObject({ action: "audit.export", actor: { id: r.ids.admin }, result: "ok" });
  });
});

describe("Plugin-Liste und Verlauf", () => {
  const PLUGIN = "@quine/plugin-storage-sqlite";

  it("GET /api/plugins liefert secretsMissing/restartRequired ohne Werte; enabled nur bei Schema mit enabled", async () => {
    const r = await roleSetup();
    const list = await r.as.admin<{ name: string; enabled?: boolean; restartRequired?: boolean; secretsMissing?: number; secrets?: { name: string; set: boolean }[] }[]>("GET", "/api/plugins");
    expect(list.status).toBe(200);
    const storage = list.json.find((p) => p.name === PLUGIN);
    expect(storage?.restartRequired).toBe(false);
    expect(storage && "enabled" in storage).toBe(false);
    for (const p of list.json) {
      if (p.secrets) expect(p.secretsMissing).toBe(p.secrets.filter((s) => !s.set).length);
    }
  });

  it("GET /api/plugins/<name>/history: nur admin, nur Einträge dieses Plugins, ohne Werte", async () => {
    const r = await roleSetup();
    expect((await r.as.admin("PUT", `/api/plugins/${PLUGIN}/config`, {})).status).toBe(200);
    const hist = await r.as.admin<AuditEntry[]>("GET", `/api/plugins/${PLUGIN}/history`);
    expect(hist.status).toBe(200);
    expect(hist.json).toHaveLength(1);
    expect(hist.json[0]).toMatchObject({ action: "plugin.configure", target: { type: "plugin" }, result: "ok" });
    const encoded = await r.as.admin<AuditEntry[]>("GET", "/api/plugins/%40quine%2Fplugin-storage-sqlite/history");
    expect(encoded.json).toHaveLength(1);
    expect((await r.as.admin<AuditEntry[]>("GET", "/api/plugins/@quine/anderes/history")).status).toBe(404);
    expect((await r.as.viewer("GET", `/api/plugins/${PLUGIN}/history`)).status).toBe(403);
    expect((await r.as.maintainer("GET", `/api/plugins/${PLUGIN}/history`)).status).toBe(403);
    expect((await r.as.viewer("GET", `/api/plugins/${PLUGIN}/config`)).status).toBe(200);
  });

  it("Audit-Filter nach Ziel", async () => {
    const r = await roleSetup();
    await r.as.admin("PUT", `/api/plugins/${PLUGIN}/config`, {});
    const hit = await r.h.quine.audit.list({ targetType: "plugin", targetId: PLUGIN }, { limit: 50 });
    expect(hit.entries.length).toBe(1);
    expect((await r.h.quine.audit.list({ targetType: "plugin", targetId: "@quine/x" }, { limit: 50 })).entries).toHaveLength(0);
    expect((await r.h.quine.audit.list({ targetType: "task" }, { limit: 50 })).entries.every((e) => e.target.type === "task")).toBe(true);
  });
});
