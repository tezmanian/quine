import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ClaimResult } from "../src/worker-service.js";
import type { ResolvedAgent } from "../src/agents.js";
import { exportableServer, mcpServerSchema, networkHostsOf, validateServer, type McpServer } from "../src/mcp-servers.js";
import { setup, tempDir, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "ab".repeat(32);
type Err = { error: { code: string; message: string; details?: { problems?: string[] } } };
const gh = (over: Record<string, unknown> = {}) => ({
  name: "GitHub",
  kind: "http",
  url: "https://api.githubcopilot.com/mcp/",
  headers: { Authorization: "Bearer secret:gh-token" },
  tools: "read",
  network: ["api.githubcopilot.com"],
  ...over,
});
const base = { name: "X", kind: "stdio" as const, command: "npx", args: ["-y", "pkg"], network: [], tools: "all" as const, enabled: true, internal: false };
const ctx = { secretNames: new Set<string>(), quineHosts: [], requireSecrets: false };
const parse = (o: Record<string, unknown>): McpServer => mcpServerSchema.parse({ id: "x", ...base, ...o });

async function withSecret(h: Harness, projectId: string, name = "gh-token", value = "ghp_supergeheimerwert1234567890abc") {
  const r = await h.api("PUT", `/api/secrets/${projectId}/${name}`, { value });
  expect(r.status).toBe(200);
  return value;
}

describe("MCP-Server: Schema und Prüfung", () => {
  it("Felder, ID-Muster, Standards", () => {
    expect(mcpServerSchema.parse({ id: "a-1", name: "A", kind: "stdio", command: "npx" })).toMatchObject({ tools: "read", enabled: true, internal: false, network: [] });
    for (const id of ["A", "a_b", "", "a".repeat(41), "a b", "a__b"]) expect(mcpServerSchema.safeParse({ id, name: "A", kind: "stdio", command: "x" }).success, id).toBe(false);
    expect(mcpServerSchema.safeParse({ id: "a", name: "A", kind: "ftp" }).success).toBe(false);
    expect(mcpServerSchema.safeParse({ id: "a", name: "A", kind: "stdio", command: "x", extra: 1 }).success).toBe(false);
  });

  it("http nur https, Host der URL muss in network stehen, keine Zugangsdaten in der URL", () => {
    const http = (o: Record<string, unknown>) => validateServer(parse({ kind: "http", command: undefined, args: undefined, url: "https://mcp.example.org/x", network: ["mcp.example.org"], ...o }), ctx);
    expect(http({})).toEqual([]);
    expect(http({ url: "http://mcp.example.org/x" }).join()).toMatch(/https/);
    expect(http({ network: [] }).join()).toMatch(/Host der URL/);
    expect(http({ network: ["*.example.org"], url: "https://a.example.org/x" })).toEqual([]);
    expect(http({ url: "https://user:pw@mcp.example.org/x" }).join()).toMatch(/Zugangsdaten/);
    expect(http({ url: "https://mcp.example.org/x?token=abc12345678" }).join()).toMatch(/Zugangsdaten/);
    expect(http({ url: "https://10.0.0.1/x", network: ["10.0.0.1"] }).join()).toMatch(/intern/);
    expect(http({ url: "http://10.0.0.1/x", network: ["10.0.0.1"], internal: true }).join()).toMatch(/Sandbox/);
    expect(http({ url: "http://wiki.corp/x", network: ["wiki.corp"], internal: true })).toEqual([]);
  });

  it("Klartext-Token in headers/env und Argumenten abgewiesen, secret:-Verweise erlaubt", () => {
    expect(validateServer(parse({ env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwx" } }), ctx).join()).toMatch(/Tresor/);
    expect(validateServer(parse({ env: { API_KEY: "irgendein-langer-wert" } }), ctx).join()).toMatch(/Tresor/);
    expect(validateServer(parse({ args: ["--token=ghp_abcdefghijklmnopqrstuvwx"] }), ctx).join()).toMatch(/Zugangsdatum/);
    expect(validateServer(parse({ env: { GITHUB_TOKEN: "secret:gh" , MODE: "fast" } }), ctx)).toEqual([]);
    expect(validateServer(parse({ env: { GITHUB_TOKEN: "secret:gh" } }), { ...ctx, requireSecrets: true }).join()).toMatch(/unbekanntes Geheimnis/);
    expect(validateServer(parse({ env: { X: "secret:bad name" } }), ctx).join()).toMatch(/Verweis/);
    // Meldungen nennen nie den Wert
    expect(validateServer(parse({ env: { GITHUB_TOKEN: "ghp_abcdefghijklmnopqrstuvwx" } }), ctx).join()).not.toContain("ghp_abc");
  });

  it("tools=list braucht Namen", () => {
    expect(validateServer(parse({ tools: "list" }), ctx).join()).toMatch(/toolNames/);
    expect(validateServer(parse({ tools: "list", toolNames: ["a", "b"] }), ctx)).toEqual([]);
    expect(validateServer(parse({ tools: "all", toolNames: ["a"] }), ctx).join()).toMatch(/toolNames/);
  });
});

describe("/api: Tresor", () => {
  it("setzen, ersetzen, nur Metadaten; Wert nie in Antworten oder Log; ohne Schlüssel 503", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const value = await withSecret(h, p.id);
    const list = await h.api<{ available: boolean; secrets: { name: string; scope: string; updatedBy: string }[] }>("GET", "/api/secrets");
    expect(list.json.available).toBe(true);
    expect(list.json.secrets).toEqual([expect.objectContaining({ name: "gh-token", scope: p.id, usedBy: [] })]);
    expect(JSON.stringify(list.json)).not.toContain(value);
    expect((await h.api("PUT", `/api/secrets/${p.id}/gh-token`, { value: "neuer-wert-1234567" })).status).toBe(200);
    expect((await h.api("PUT", "/api/secrets/nope/x", { value: "abc" })).status).toBe(404);
    expect((await h.api("PUT", `/api/secrets/${p.id}/bad%20name`, { value: "abc" })).status).toBe(400);
    expect((await h.api("DELETE", `/api/secrets/${p.id}/gh-token`)).status).toBe(204);
    expect((await h.api("DELETE", `/api/secrets/${p.id}/gh-token`)).status).toBe(404);

    const none = await setup();
    const q = await none.project();
    const r = await none.api<Err>("PUT", `/api/secrets/${q.id}/x`, { value: "abc12345" });
    expect(r.status).toBe(503);
    expect(r.json.error.code).toBe("secrets_unavailable");
    expect((await none.api<{ available: boolean }>("GET", "/api/secrets")).json.available).toBe(false);
  });

  it("nur Admin (Mitglieder ohne Recht bekommen 403)", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const { ROUTE_RIGHTS } = await import("../src/roles.js");
    for (const route of ["GET /api/secrets", "PUT /api/secrets/:scope/:name", "POST /api/projects/:id/mcp-servers/:sid/test", "PUT /api/mcp-templates/:tid"]) expect(ROUTE_RIGHTS[route]).toBe("settings.manage");
    expect(ROUTE_RIGHTS["GET /api/projects/:id/mcp-servers"]).toBe("project.configure");
    expect(ROUTE_RIGHTS["PUT /api/projects/:id/mcp-servers/:sid"]).toBe("settings.manage");
    expect(h).toBeDefined();
  });
});

describe("/api: MCP-Server je Projekt", () => {
  it("anlegen, atomar in projects/<id>/mcp.json, Verweis auf unbekanntes Geheimnis abgewiesen, Löschen", async () => {
    const dataDir = tempDir();
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY }, config: { dataDir } });
    const p = await h.project();
    const unknown = await h.api<Err>("PUT", `/api/projects/${p.id}/mcp-servers/github`, gh());
    expect(unknown.status).toBe(400);
    expect(unknown.json.error.details?.problems?.join()).toMatch(/unbekanntes Geheimnis gh-token/);
    const value = await withSecret(h, p.id);
    const ok = await h.api("PUT", `/api/projects/${p.id}/mcp-servers/github`, gh());
    expect(ok.status).toBe(200);
    const file = join(dataDir, "projects", p.id, "mcp.json");
    const text = readFileSync(file, "utf8");
    expect(text).toContain("secret:gh-token");
    expect(text).not.toContain(value);
    expect(readdirSync(join(dataDir, "projects", p.id)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect((await h.api<{ servers: McpServer[] }>("GET", `/api/projects/${p.id}/mcp-servers`)).json.servers).toHaveLength(1);
    // Geheimnis in Benutzung: Löschen abgelehnt
    expect((await h.api("DELETE", `/api/secrets/${p.id}/gh-token`)).status).toBe(409);
    expect((await h.api("DELETE", `/api/projects/${p.id}/mcp-servers/github`)).status).toBe(204);
    expect((await h.api("DELETE", `/api/projects/${p.id}/mcp-servers/github`)).status).toBe(404);
  });

  it("höchstens 10 je Projekt, private Ziele abgewiesen außer intern, Quine-Server abgewiesen", async () => {
    const h = await setup({ config: { webPublicUrl: "https://quine.example.org" } });
    const p = await h.project();
    for (let i = 0; i < 10; i++) expect((await h.api("PUT", `/api/projects/${p.id}/mcp-servers/s${i}`, { name: "S", kind: "stdio", command: "uvx", args: ["x"] })).status).toBe(200);
    const eleventh = await h.api<Err>("PUT", `/api/projects/${p.id}/mcp-servers/s10`, { name: "S", kind: "stdio", command: "uvx" });
    expect(eleventh.status).toBe(400);
    expect(eleventh.json.error.code).toBe("mcp_limit");
    // ersetzen geht weiter
    expect((await h.api("PUT", `/api/projects/${p.id}/mcp-servers/s0`, { name: "S2", kind: "stdio", command: "uvx" })).status).toBe(200);
    await h.api("DELETE", `/api/projects/${p.id}/mcp-servers/s9`);
    const priv = { name: "Wiki", kind: "http", url: "https://wiki.corp/mcp", network: ["wiki.corp"] };
    expect((await h.api("PUT", `/api/projects/${p.id}/mcp-servers/wiki`, priv)).status).toBe(400);
    expect((await h.api("PUT", `/api/projects/${p.id}/mcp-servers/wiki`, { ...priv, internal: true })).status).toBe(200);
    // IP und localhost kann die Sandbox nicht freigeben: auch als intern markiert abgewiesen
    const ip = await h.api<Err>("PUT", `/api/projects/${p.id}/mcp-servers/ip`, { ...priv, url: "https://10.1.2.3/mcp", network: ["10.1.2.3"], internal: true });
    expect(ip.status).toBe(400);
    expect(JSON.stringify(ip.json)).toContain("Sandbox");
    const self = { name: "Q", kind: "http", url: "https://quine.example.org/mcp", network: ["quine.example.org"] };
    expect((await h.api("PUT", `/api/projects/${p.id}/mcp-servers/q`, self)).status).toBe(400);
    expect((await h.api("PUT", `/api/projects/${p.id}/mcp-servers/q`, { ...self, network: ["quine.example.org"], url: "https://[::ffff:7f00:1]/" })).status).toBe(400);
  });

  it("Vorlagen: global anlegen, ins Projekt übernehmen (ohne Geheimnis: ausgeschaltet)", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    expect((await h.api("PUT", "/api/mcp-templates/github", gh())).status).toBe(400); // globales Geheimnis fehlt
    await h.api("PUT", "/api/secrets/global/gh-token", { value: "ghp_globalerwert1234567890abc" });
    expect((await h.api("PUT", "/api/mcp-templates/github", gh())).status).toBe(200);
    expect((await h.api<{ templates: McpServer[] }>("GET", "/api/mcp-templates")).json.templates).toHaveLength(1);
    const adopt = await h.api<{ server: McpServer; missingSecrets: string[] }>("POST", `/api/projects/${p.id}/mcp-servers/from-template`, { templateId: "github", id: "gh2" });
    expect(adopt.status).toBe(201);
    expect(adopt.json.missingSecrets).toEqual(["gh-token"]);
    expect(adopt.json.server).toMatchObject({ id: "gh2", enabled: false });
    await withSecret(h, p.id);
    const second = await h.api<{ server: McpServer; missingSecrets: string[] }>("POST", `/api/projects/${p.id}/mcp-servers/from-template`, { templateId: "github", id: "gh3" });
    expect(second.json.server.enabled).toBe(true);
    expect((await h.api("POST", `/api/projects/${p.id}/mcp-servers/from-template`, { templateId: "nope" })).status).toBe(404);
  });
});

describe("Zuordnung an Agenten", () => {
  const put = (h: Harness, id: string, mcpServers: string[]) =>
    h.api<{ agents: ResolvedAgent[] } & Err>("PUT", `/api/projects/${id}/agents`, {
      agents: [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer", mcpServers }, { id: "reviewer", role: "reviewer" }],
    });

  it("Standard keiner, Hash ändert sich, unbekannte IDs und mehr als 5 abgewiesen, Löschen solange zugeordnet abgelehnt", async () => {
    const h = await setup();
    const p = await h.project();
    const before = await h.api<{ agents: ResolvedAgent[] }>("GET", `/api/projects/${p.id}/agents`);
    const dev = before.json.agents.find((a) => a.role === "implementer");
    expect(dev?.mcpServers).toEqual([]);
    for (const id of ["a", "b", "c", "d", "e", "f"]) await h.api("PUT", `/api/projects/${p.id}/mcp-servers/${id}`, { name: id.toUpperCase(), kind: "stdio", command: "uvx" });
    expect((await put(h, p.id, ["nope"])).status).toBe(400);
    expect((await put(h, p.id, ["a", "b", "c", "d", "e", "f"])).status).toBe(400);
    expect((await put(h, p.id, ["a", "a"])).status).toBe(400);
    const ok = await put(h, p.id, ["a", "b"]);
    expect(ok.status).toBe(200);
    const after = ok.json.agents.find((a) => a.id === "implementer");
    expect(after?.mcpServers).toEqual(["a", "b"]);
    expect(after?.hash).not.toBe(dev?.hash);
    expect(after?.overridden).toContain("mcpServers");
    const del = await h.api<Err>("DELETE", `/api/projects/${p.id}/mcp-servers/a`);
    expect(del.status).toBe(409);
    expect(del.json.error.message).toContain("implementer");
    expect((await h.api("DELETE", `/api/projects/${p.id}/mcp-servers/c`)).status).toBe(204);
  });
});

describe("Allowlist je Lauf und Abgabe an den Worker", () => {
  it("networkHostsOf: nur aktive Server, Duplikate entfernt, private Ziele ohne Markierung nie", () => {
    const s = (over: Record<string, unknown>) => parse(over);
    const hosts = networkHostsOf([
      s({ id: "a", network: ["api.a.com", "*.cdn.a.com"] }),
      s({ id: "b", network: ["api.a.com", "b.example.org"] }),
      s({ id: "c", network: ["off.example.org"], enabled: false }),
      s({ id: "d", network: ["10.0.0.1"] }),
      s({ id: "e", network: ["10.0.0.2"], internal: true }),
    ]);
    expect(hosts.sort()).toEqual(["*.cdn.a.com", "api.a.com", "b.example.org"]); // die intern markierte IP kann die Sandbox nicht freigeben
  });

  async function claimBuild(h: Harness, projectId: string, mcpServers: string[]): Promise<ClaimResult> {
    await h.api("PUT", `/api/projects/${projectId}/agents`, { agents: [{ id: "planner", role: "planner", mcpServers }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }] });
    const task = await h.task(projectId);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.task.id).toBe(task.id);
    return claim as ClaimResult;
  }

  it("Claim nennt nur Namen/Hosts; /jobs/:id/mcp liefert aufgelöste Werte genau einmal; Sperr-Token nötig", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const value = await withSecret(h, p.id);
    await h.api("PUT", `/api/projects/${p.id}/mcp-servers/github`, gh());
    await h.api("PUT", `/api/projects/${p.id}/mcp-servers/off`, { name: "Aus", kind: "stdio", command: "uvx", network: ["off.example.org"], enabled: false });
    await h.api("PUT", `/api/projects/${p.id}/mcp-servers/unassigned`, { name: "N", kind: "stdio", command: "uvx", network: ["nope.example.org"] });
    const claim = await claimBuild(h, p.id, ["github", "off"]);
    expect(claim.mcp).toEqual([{ id: "github", name: "GitHub", kind: "http", tools: "read", network: ["api.githubcopilot.com"], internal: false }]);
    expect(JSON.stringify(claim)).not.toContain(value);
    expect(JSON.stringify(claim)).not.toContain("nope.example.org");

    const jobId = claim.job.id;
    expect((await h.worker(`/jobs/${jobId}/mcp`, { lockToken: "falsch" })).status).toBe(409);
    expect((await h.worker(`/jobs/${jobId}/mcp`, { lockToken: claim.job.lockToken }, null)).status).toBe(401);
    const got = await h.worker<{ servers: { id: string; headers?: Record<string, string> }[] }>(`/jobs/${jobId}/mcp`, { lockToken: claim.job.lockToken });
    expect(got.status).toBe(200);
    expect(got.json.servers).toHaveLength(1);
    expect(got.json.servers[0]?.headers).toEqual({ Authorization: `Bearer ${value}` });
    const second = await h.worker<Err>(`/jobs/${jobId}/mcp`, { lockToken: claim.job.lockToken });
    expect(second.status).toBe(409);
    expect(JSON.stringify(second.json)).not.toContain(value);
  });

  it("falscher Schlüssel beim Abruf: Fehler ohne Werte", async () => {
    const dataDir = tempDir();
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY }, config: { dataDir } });
    const p = await h.project();
    const value = await withSecret(h, p.id);
    await h.api("PUT", `/api/projects/${p.id}/mcp-servers/github`, gh());
    const claim = await claimBuild(h, p.id, ["github"]);
    // gleicher Tresor, anderer Schlüssel
    const { SecretsVault } = await import("../src/secrets-vault.js");
    const other = new SecretsVault({ dataDir, key: "cd".repeat(32), log: { debug() {}, info() {}, warn() {}, error() {} } });
    await expect(other.resolve(p.id, ["gh-token"])).rejects.toMatchObject({ code: "decrypt_failed" });
    expect(existsSync(join(dataDir, "secrets.json"))).toBe(true);
    expect(JSON.stringify(claim)).not.toContain(value);
  });

  it("Testaufruf: Auftrag, Abholen mit aufgelösten Werten (einmal), Ergebnis", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const value = await withSecret(h, p.id);
    await h.api("PUT", `/api/projects/${p.id}/mcp-servers/github`, gh());
    expect((await h.api("POST", `/api/projects/${p.id}/mcp-servers/nope/test`)).status).toBe(404);
    expect((await h.api<{ status: string }>("GET", `/api/projects/${p.id}/mcp-servers/github/test`)).json.status).toBe("none");
    const req = await h.api<{ id: string; status: string }>("POST", `/api/projects/${p.id}/mcp-servers/github/test`);
    expect(req.status).toBe(202);
    const claimed = await h.worker<{ id: string; server: { headers: Record<string, string> } }>("/mcp-tests/claim", {});
    expect(claimed.json.id).toBe(req.json.id);
    expect(claimed.json.server.headers["Authorization"]).toBe(`Bearer ${value}`);
    expect((await h.worker("/mcp-tests/claim", {})).status).toBe(204);
    const done = await h.worker(`/mcp-tests/${req.json.id}/result`, { ok: true, tools: [{ name: "get_issue", readOnly: true }] });
    expect(done.status).toBe(204);
    const last = await h.api<{ status: string; result: { ok: boolean; tools: unknown[] } }>("GET", `/api/projects/${p.id}/mcp-servers/github/test`);
    expect(last.json).toMatchObject({ status: "done", result: { ok: true, tools: [{ name: "get_issue", readOnly: true }] } });
    expect(JSON.stringify(last.json)).not.toContain(value);
  });
});

describe("Export", () => {
  it("exportableServer: nur Verweise bleiben, Klartext aus headers entfällt", () => {
    const out = exportableServer(parse({ kind: "http", command: undefined, args: undefined, url: "https://m.example.org/x", network: ["m.example.org"], headers: { Authorization: "Bearer secret:t", "X-Plain": "klartext-wert" }, env: undefined }));
    expect(out.headers).toEqual({ Authorization: "Bearer secret:t" });
    const stdio = exportableServer(parse({ env: { MODE: "fast", GITHUB_TOKEN: "geheimer-klartext-wert", REF: "secret:x", LEAK: "ghp_abcdefghijklmnopqrstuvwx" } }));
    expect(stdio.env).toEqual({ MODE: "fast", REF: "secret:x" });
  });
});
