import { describe, expect, it } from "vitest";
import { TOOLS } from "../src/mcp/tools.js";
import { WRITE_TOOLS } from "../src/mcp/write-tools.js";
import { ROUTE_ACCESS, ROUTE_RIGHTS } from "../src/roles.js";
import { asSession } from "./helpers.js";
import { mcpSetup } from "./mcp-helpers.js";
import { roleSetup } from "./roles-helpers.js";
import { setup, type Harness } from "./helpers.js";

type Err = { error: { code: string; message: string } };
type Defn = { id: string; name: string; command: string; enabled: boolean; trigger: { kind: string }; timeoutMinutes: number; format: string; type: string };
const body = (over: Record<string, unknown> = {}) => ({ name: "Audit", type: "audit", trigger: { kind: "schedule", every: "daily" }, command: "composer audit --format=json", format: "composer-audit", ...over });
/** Beispiel-Token nur zur Laufzeit zusammengesetzt (kein Secret im Quelltext) */
const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const auditOf = async (h: Harness, action: string) => (await h.quine.audit.list({ action }, { limit: 50 })).entries;

const ROUTES = {
  list: "GET /api/projects/:id/automations",
  runs: "GET /api/projects/:id/automations/:aid/runs",
  create: "POST /api/projects/:id/automations",
  update: "PATCH /api/projects/:id/automations/:aid",
  remove: "DELETE /api/projects/:id/automations/:aid",
  run: "POST /api/projects/:id/automations/:aid/run",
} as const;

describe("Automatisierungen: REST", () => {
  it("anlegen (Standard aus), lesen, ändern, auslösen, löschen; Fehler sind 400/404/409", async () => {
    const h = await setup();
    const p = await h.project();
    const empty = (await h.api<{ enabled: boolean; automations: Defn[] }>("GET", `/api/projects/${p.id}/automations`)).json;
    expect(empty).toEqual({ enabled: false, automations: [] });

    const created = await h.api<Defn>("POST", `/api/projects/${p.id}/automations`, body());
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ name: "Audit", enabled: false, timeoutMinutes: 10, trigger: { kind: "schedule" }, format: "composer-audit" });
    const id = created.json.id;

    expect((await h.api<Err>("POST", `/api/projects/${p.id}/automations`, body())).json.error.code).toBe("automation_name_taken");
    expect((await h.api("POST", `/api/projects/${p.id}/automations`, { ...body({ name: "B" }), command: undefined })).status).toBe(400);
    expect((await h.api("POST", `/api/projects/${p.id}/automations`, body({ name: "B", type: "licenses" }))).status).toBe(400);
    expect((await h.api("POST", `/api/projects/${p.id}/automations`, body({ name: "B", trigger: { kind: "webhook" } }))).status).toBe(400);
    expect((await h.api("POST", `/api/projects/${p.id}/automations`, { ...body({ name: "B" }), unbekannt: 1 })).status).toBe(400);
    expect((await h.api("POST", "/api/projects/00000000-0000-7000-8000-000000000009/automations", body())).status).toBe(404);
    expect((await h.api("PATCH", `/api/projects/${p.id}/automations/nix`, { enabled: true })).status).toBe(404);

    // Auslösen: erst die Einstellung, dann die Automatisierung
    expect((await h.api<Err>("POST", `/api/projects/${p.id}/automations/${id}/run`)).json.error.code).toBe("automations_disabled");
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.enabled": true });
    expect((await h.api<Err>("POST", `/api/projects/${p.id}/automations/${id}/run`)).json.error.code).toBe("automation_disabled");
    const patched = await h.api<Defn>("PATCH", `/api/projects/${p.id}/automations/${id}`, { enabled: true, command: "osv-scanner --format json .", format: "osv", trigger: { kind: "after-merge" } });
    expect(patched.json).toMatchObject({ enabled: true, format: "osv", trigger: { kind: "after-merge" } });
    expect((await h.api("POST", `/api/projects/${p.id}/automations/${id}/run`)).status).toBe(202);
    expect((await h.api<Err>("POST", `/api/projects/${p.id}/automations/${id}/run`)).status).toBe(409);
    expect((await h.api<{ runs: unknown[] }>("GET", `/api/projects/${p.id}/automations/${id}/runs`)).json.runs).toEqual([]);

    expect((await h.api("DELETE", `/api/projects/${p.id}/automations/${id}`)).status).toBe(204);
    expect((await h.api("DELETE", `/api/projects/${p.id}/automations/${id}`)).status).toBe(404);
    // der Auslöser wurde mit dem Löschen verworfen: kein Job
    expect(await h.claim({ kinds: ["automation"] })).toBeUndefined();
  });

  it("Audit-Log: anlegen, ändern, auslösen, löschen mit Name/Typ/Auslöser; nie Ausgabe, Token oder der volle Befehl", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "automations.enabled": true });
    const rejected = await h.api("POST", `/api/projects/${p.id}/automations`, body({ name: "mit Token", command: `curl -u x:${ghToken()} http://x` }));
    expect(rejected.status).toBe(400);
    const id = (await h.api<Defn>("POST", `/api/projects/${p.id}/automations`, body({ enabled: true, command: `audit-tool ${"--sehr-lange-option ".repeat(20)}` }))).json.id;
    await h.api("PATCH", `/api/projects/${p.id}/automations/${id}`, { timeoutMinutes: 5 });
    await h.api("POST", `/api/projects/${p.id}/automations/${id}/run`);
    await h.api("DELETE", `/api/projects/${p.id}/automations/${id}`);
    for (const action of ["automation.create", "automation.update", "automation.run", "automation.delete"]) {
      const entries = (await auditOf(h, action)).filter((e) => e.result === "ok");
      expect(entries, action).toHaveLength(1);
      expect(entries[0]).toMatchObject({ result: "ok", projectId: p.id, target: { type: "automation", id } });
      expect(entries[0]?.detail ?? "", action).toContain("name=Audit");
      expect(entries[0]?.detail ?? "", action).toContain("type=audit");
    }
    expect((await auditOf(h, "automation.create")).map((e) => e.result).sort(), "auch der abgelehnte Versuch steht im Log").toEqual(["failed", "ok"]);
    expect((await auditOf(h, "automation.update"))[0]?.detail).toContain("fields=timeoutMinutes");
    const all = JSON.stringify((await h.quine.audit.list({ action: "automation" }, { limit: 50 })).entries);
    expect(all).not.toContain(ghToken());
    expect(all).not.toContain("--sehr-lange-option ".repeat(10));
    expect((await h.api("POST", `/api/projects/${p.id}/automations`, body({ name: "mit Token", command: ghToken() }))).status).toBe(400);
    expect(JSON.stringify((await h.quine.audit.list({}, { limit: 100 })).entries)).not.toContain(ghToken());
  });

  it("die Antwort schwärzt bekannte Token-Muster im Befehl (ein vorhandener Eintrag verrät nichts)", async () => {
    const h = await setup();
    const p = await h.project();
    const id = (await h.api<Defn>("POST", `/api/projects/${p.id}/automations`, body())).json.id;
    const { writeFileSync, readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const file = join(h.dataDir, "projects", p.id, "automations.json");
    const data = JSON.parse(readFileSync(file, "utf8")) as { automations: Defn[] };
    data.automations[0]!.command = `x ${ghToken()}`;
    writeFileSync(file, JSON.stringify(data));
    const got = await h.api<{ automations: Defn[] }>("GET", `/api/projects/${p.id}/automations`);
    expect(JSON.stringify(got.json)).not.toContain(ghToken());
    expect(got.json.automations[0]?.id).toBe(id);
  });
});

describe("Automatisierungen: Rechte an jedem Einstieg", () => {
  it("ROUTE_RIGHTS: lesen viewer, schreiben project.configure (maintainer); alle Routen sind in ROUTE_ACCESS", () => {
    for (const route of [ROUTES.list, ROUTES.runs]) expect(ROUTE_ACCESS[route], route).toBe("viewer");
    for (const route of [ROUTES.create, ROUTES.update, ROUTES.remove, ROUTES.run]) {
      expect(ROUTE_RIGHTS[route], route).toBe("project.configure");
      expect(ROUTE_ACCESS[route], route).toBeDefined();
    }
  });

  it("REST: Betrachter und Mitglied werden bei jeder schreibenden Route abgelehnt (403), Lesen darf der Betrachter", async () => {
    const r = await roleSetup();
    const p = await r.h.project();
    const created = await r.as.maintainer<Defn>("POST", `/api/projects/${p.id}/automations`, body({ enabled: true }));
    expect(created.status).toBe(201);
    const id = created.json.id;
    await r.as.admin("PATCH", `/api/projects/${p.id}/settings`, { "automations.enabled": true });
    for (const role of ["viewer", "member"] as const) {
      expect((await r.as[role]("POST", `/api/projects/${p.id}/automations`, body({ name: `x-${role}` }))).status, `${role} anlegen`).toBe(403);
      expect((await r.as[role]("PATCH", `/api/projects/${p.id}/automations/${id}`, { enabled: false })).status, `${role} ändern`).toBe(403);
      expect((await r.as[role]("POST", `/api/projects/${p.id}/automations/${id}/run`)).status, `${role} auslösen`).toBe(403);
      expect((await r.as[role]("DELETE", `/api/projects/${p.id}/automations/${id}`)).status, `${role} löschen`).toBe(403);
    }
    expect((await r.as.viewer("GET", `/api/projects/${p.id}/automations`)).status).toBe(200);
    expect((await r.as.viewer("GET", `/api/projects/${p.id}/automations/${id}/runs`)).status).toBe(200);
    expect((await r.as.maintainer("POST", `/api/projects/${p.id}/automations/${id}/run`)).status).toBe(202);
    // nichts hat sich geändert, die abgelehnten Versuche stehen im Audit-Log
    expect((await r.as.admin<{ automations: Defn[] }>("GET", `/api/projects/${p.id}/automations`)).json.automations).toHaveLength(1);
    const denied = (await r.h.quine.audit.list({ result: "denied", action: "automation" }, { limit: 50 })).entries;
    expect(denied.length).toBeGreaterThanOrEqual(8);
  });

  it("tokenMax: API-Tokens gelten nur am MCP-Zugang; ein Token mit Höchstrolle bleibt auch für einen Admin unter project.configure und kann die Einstellung nicht setzen", async () => {
    const m = await mcpSetup();
    await m.h.quine.settings.update({ "mcp.write": true });
    const p = await m.h.project();
    const admin = asSession(m.h, m.ada.session);
    const id = (await admin<Defn>("POST", `/api/projects/${p.id}/automations`, body({ enabled: true }))).json.id;
    for (const role of ["viewer", "member"] as const) {
      const t = await m.token(m.ada, { name: `limit-${role}`, role });
      // REST kennt keine API-Tokens: nie ein Weg an der Rechteprüfung vorbei
      const rest = (method: string, path: string, data?: unknown) => m.h.request(method, path, data, { authorization: `Bearer ${t.token}` });
      expect((await rest("POST", `/api/projects/${p.id}/automations`, body({ name: `t-${role}` }))).status, `${role} anlegen`).toBe(401);
      expect((await rest("POST", `/api/projects/${p.id}/automations/${id}/run`)).status, `${role} auslösen`).toBe(401);
      // der MCP-Weg, auf dem Projekteinstellungen änderbar sind, ist durch die Höchstrolle gedeckelt
      const set = await m.call(t.token, "set_project_setting", { projectId: p.id, key: "automations.enabled", value: true });
      expect(set.isError, `${role} Einstellung`).toBe(true);
    }
    expect((await admin<{ enabled: boolean; automations: Defn[] }>("GET", `/api/projects/${p.id}/automations`)).json).toMatchObject({ enabled: false, automations: [{ id }] });
  });

  it("MCP: es gibt kein Werkzeug für Automatisierungen; die Einstellung selbst ändern Mitglieder und Betrachter nicht", async () => {
    const m = await mcpSetup();
    await m.h.quine.settings.update({ "mcp.write": true });
    const p = await m.h.project();
    const routes = [...TOOLS, ...WRITE_TOOLS].flatMap((t) => t.routes);
    expect(routes.filter((r) => r.includes("/automations"))).toEqual([]);
    const member = await m.token(m.bob, { name: "member", role: "member" });
    const viewer = await m.token(m.carol, { name: "viewer", role: "viewer" });
    for (const t of [member, viewer]) {
      const r = await m.call(t.token, "set_project_setting", { projectId: p.id, key: "automations.enabled", value: true });
      expect(r.isError).toBe(true);
    }
    const effective = (await m.h.api<Record<string, unknown>>("GET", `/api/projects/${p.id}/settings`)).json;
    expect(JSON.stringify(effective)).toContain("automations.enabled");
    // mit Recht (Admin-Token) geht es: der Weg ist derselbe wie für jede Projekteinstellung
    const admin = await m.token(m.ada, { name: "admin", role: "admin" });
    expect((await m.call(admin.token, "set_project_setting", { projectId: p.id, key: "automations.enabled", value: true })).isError).toBe(false);
  });

  it("Chat: die Befehle des Chats (freigeben, ablehnen, antworten) berühren Automatisierungen nie", async () => {
    const { readFileSync } = await import("node:fs");
    const { fileURLToPath } = await import("node:url");
    const chat = readFileSync(fileURLToPath(new URL("../src/chat.ts", import.meta.url)), "utf8");
    expect(chat).not.toMatch(/automation/i);
  });
});
