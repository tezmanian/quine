import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { UI_ACTIONS } from "../src/roles.js";
import { TOKEN, setup, type Harness } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "ab".repeat(32);
const CAPS = "ci-hold,agent-secrets";
/** Beispielwerte nur zur Laufzeit zusammensetzen */
const token = (tag: string) => ["tok", tag, "z".repeat(24)].join("-");
const authJson = (access: string, refresh: string) => JSON.stringify({ tokens: { access_token: access, refresh_token: refresh } });
const AGENTS = (plugin: string) => ({ agents: ["planner", "implementer", "reviewer"].map((role) => ({ id: role, role, plugin })) });

interface Listed {
  available: boolean;
  enabled: boolean;
  secrets: { name: string; plugins: string[]; rotating: boolean; source: string; env: string; global: { updatedBy: string; updatedAt: string } | null; overrides: { projectId: string }[] }[];
}

async function audit(h: Harness): Promise<{ action: string; target: { type: string; id: string }; result: string; detail?: string; projectId?: string }[]> {
  await h.quine.audit.flush();
  const dir = join(h.dataDir, "audit");
  return readdirSync(dir).flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)));
}
const auditText = (h: Harness): string => {
  const dir = join(h.dataDir, "audit");
  return readdirSync(dir).map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
};

describe("Verwaltung der Zugangsdaten der Agenten", () => {
  it("Admin setzt und löscht global und je Projekt; GET zeigt Quelle und Metadaten, nie den Wert", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const value = token("global");
    const first = await h.api<Listed>("GET", "/api/agent-secrets");
    expect(first.json).toMatchObject({ available: true, enabled: false });
    expect(first.json.secrets.map((s) => [s.name, s.source, s.env, s.rotating])).toEqual([["CODEX_AUTH_JSON", "none", "unknown", true], ["FAKE_AGENT_TOKEN", "none", "unknown", false]]);
    expect((await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value })).status).toBe(200);
    const withOverride = token("projekt");
    expect((await h.api("PUT", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`, { value: withOverride })).status).toBe(200);
    const global = (await h.api<Listed>("GET", "/api/agent-secrets")).json.secrets.find((s) => s.name === "FAKE_AGENT_TOKEN");
    expect(global).toMatchObject({ source: "global", global: { updatedBy: "system" }, overrides: [{ projectId: p.id }] });
    const scoped = (await h.api<Listed>("GET", `/api/agent-secrets?projectId=${p.id}`)).json.secrets.find((s) => s.name === "FAKE_AGENT_TOKEN");
    expect(scoped?.source).toBe("project");
    const body = JSON.stringify((await h.api("GET", `/api/agent-secrets?projectId=${p.id}`)).json);
    expect(body).not.toContain(value);
    expect(body).not.toContain(withOverride);
    expect((await h.api("DELETE", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`)).status).toBe(204);
    expect((await h.api("DELETE", "/api/agent-secrets/FAKE_AGENT_TOKEN")).status).toBe(204);
    expect((await h.api("DELETE", "/api/agent-secrets/FAKE_AGENT_TOKEN")).status).toBe(404);
    expect((await h.api<Listed>("GET", "/api/agent-secrets")).json.secrets.every((s) => s.source === "none")).toBe(true);
  });

  it("Quelle .env aus der Meldung des Workers: gesetzt oder nicht gesetzt, nur Namen", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const report = { workerId: "w1", effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 1000, source: "default" } }, agentSecretsEnv: ["FAKE_AGENT_TOKEN"] };
    const r = await h.worker("/settings", report);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const list = (await h.api<Listed>("GET", "/api/agent-secrets")).json.secrets;
    expect(list.map((s) => [s.name, s.env, s.source])).toEqual([["CODEX_AUTH_JSON", "unset", "none"], ["FAKE_AGENT_TOKEN", "set", "env"]]);
    // Ein Tresor-Wert geht vor .env
    await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a") });
    expect((await h.api<Listed>("GET", "/api/agent-secrets")).json.secrets.find((s) => s.name === "FAKE_AGENT_TOKEN")?.source).toBe("global");
  });

  it("nur deklarierte Namen; unbekannte Namen, unbekanntes Projekt, ungültiger Body", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    expect((await h.api<{ error: { code: string } }>("PUT", "/api/agent-secrets/GH_TOKEN", { value: token("a") })).json.error.code).toBe("agent_secret_unknown");
    expect((await h.api("PUT", "/api/projects/gibt-es-nicht/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a") })).status).toBe(404);
    expect((await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: "" })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a"), extra: 1 })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: "zwei\nzeilen" })).status).toBe(400);
  });

  it("rotierender Name: nur auth.json-Form (mehrzeilig eingefügtes JSON wird einzeilig gespeichert)", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    expect((await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: "kein json" })).status).toBe(400);
    expect((await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: JSON.stringify({ tokens: {} }) })).status).toBe(400);
    const pretty = JSON.stringify(JSON.parse(authJson(token("acc"), token("ref"))), null, 2);
    expect((await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: pretty })).status).toBe(200);
    expect((await h.quine.vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.value).toBe(authJson(token("acc"), token("ref")));
    // der Wert des Worker-Tokens gehört nicht in die Zugangsdaten
    const bad = (await h.api<{ error: { code: string; message: string } }>("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: authJson(TOKEN, token("ref")) }));
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).not.toContain(TOKEN);
  });

  it("ohne QUINE_SECRETS_KEY: Schreibaufrufe 503 secrets_unavailable, Lesen meldet available=false", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"] });
    const p = await h.project();
    for (const [m, path] of [["PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN"], ["DELETE", "/api/agent-secrets/FAKE_AGENT_TOKEN"], ["PUT", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`], ["DELETE", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`]] as const) {
      const r = await h.api<{ error: { code: string } }>(m, path, m === "PUT" ? { value: token("a") } : undefined);
      expect([m, path, r.status, r.json.error.code]).toEqual([m, path, 503, "secrets_unavailable"]);
    }
    expect((await h.api<Listed>("GET", "/api/agent-secrets")).json.available).toBe(false);
  });

  it("die allgemeine Tresor-Route lehnt den Bereich agents und die Namen der Agenten ab; der Bereich fehlt in GET /api/secrets", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a") });
    await h.api("PUT", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`, { value: token("b") });
    for (const [m, path] of [["PUT", "/api/secrets/agents/FAKE_AGENT_TOKEN"], ["DELETE", "/api/secrets/agents/FAKE_AGENT_TOKEN"], ["PUT", `/api/secrets/${p.id}/FAKE_AGENT_TOKEN`], ["DELETE", `/api/secrets/${p.id}/FAKE_AGENT_TOKEN`]] as const) {
      const r = await h.api<{ error: { code: string } }>(m, path, m === "PUT" ? { value: token("c") } : undefined);
      expect([m, path, r.status, r.json.error.code]).toEqual([m, path, 400, "use_agent_secrets"]);
    }
    expect((await h.api<{ secrets: unknown[] }>("GET", "/api/secrets")).json.secrets).toEqual([]);
    // Wert unverändert
    expect((await h.quine.vault.resolveWithVersion("agents", "FAKE_AGENT_TOKEN"))?.value).toBe(token("a"));
  });

  it("Audit: agent_secret.set und agent_secret.delete mit Name und Bereich, nie Wert, Länge oder Prüfsumme", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const value = token("audit");
    await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value });
    await h.api("PUT", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`, { value: token("projekt") });
    await h.api("DELETE", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`);
    await h.api("DELETE", "/api/agent-secrets/FAKE_AGENT_TOKEN");
    const entries = (await audit(h)).filter((e) => e.action.startsWith("agent_secret."));
    expect(entries.map((e) => [e.action, e.target.id.replace(p.id, "<p>"), e.detail, e.result])).toEqual([
      ["agent_secret.set", "global/FAKE_AGENT_TOKEN", "Bereich global", "ok"],
      ["agent_secret.set", "<p>/FAKE_AGENT_TOKEN", "Bereich Projekt", "ok"],
      ["agent_secret.delete", "<p>/FAKE_AGENT_TOKEN", "Bereich Projekt", "ok"],
      ["agent_secret.delete", "global/FAKE_AGENT_TOKEN", "Bereich global", "ok"],
    ]);
    const text = auditText(h);
    for (const secret of [value, token("projekt")]) expect(text).not.toContain(secret);
    expect(text).not.toMatch(/"detail":"[^"]*(Länge|length|value)/i);
  });

  it("Audit auch bei abgelehnten Anfragen ohne Wert (400 und ohne Schlüssel)", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"] });
    const value = token("abgelehnt");
    await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value });
    await h.api("PUT", "/api/agent-secrets/UNBEKANNT", { value });
    const entries = (await audit(h)).filter((e) => e.action.startsWith("agent_secret."));
    expect(entries.map((e) => e.result)).toEqual(["failed", "denied"]); // 503 ohne Schlüssel, 404 für den unbekannten Namen
    expect(auditText(h)).not.toContain(value);
  });
});

describe("Anmeldung testen (nur Form)", () => {
  interface Tested {
    ok: boolean;
    mode: string;
  }
  it("prüft den gültigen Tresorwert (Projekt vor global), antwortet nur mit ok und mode, nie mit Wert oder Länge", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const value = token("test");
    expect((await h.api<Tested>("POST", "/api/agent-secrets/FAKE_AGENT_TOKEN/test")).json).toEqual({ ok: false, mode: "none" });
    await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value });
    const r = await h.api<Tested>("POST", "/api/agent-secrets/FAKE_AGENT_TOKEN/test");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ ok: true, mode: "format" });
    expect(JSON.stringify(r.json)).not.toContain(value);
    // Projektseite ohne Überschreibung: gilt der globale Wert
    expect((await h.api<Tested>("POST", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN/test`)).json).toEqual({ ok: true, mode: "format" });
    // rotierender Name: auth.json-Form
    await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: authJson(token("acc"), token("ref")) });
    expect((await h.api<Tested>("POST", "/api/agent-secrets/CODEX_AUTH_JSON/test")).json).toEqual({ ok: true, mode: "format" });
    // kein Agent-Lauf, keine Änderung am Wert
    expect((await h.quine.vault.resolveWithVersion("agents", "FAKE_AGENT_TOKEN"))?.value).toBe(value);
  });

  it("Wert aus .env ist nicht prüfbar; 404 für unbekannte Namen und Projekte; 503 ohne Schlüssel", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    await h.worker("/settings", { workerId: "w1", effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 1000, source: "default" } }, agentSecretsEnv: ["FAKE_AGENT_TOKEN"] });
    expect((await h.api<Tested>("POST", "/api/agent-secrets/FAKE_AGENT_TOKEN/test")).json).toEqual({ ok: false, mode: "env" });
    expect((await h.api<{ error: { code: string } }>("POST", "/api/agent-secrets/GH_TOKEN/test")).json.error.code).toBe("agent_secret_unknown");
    expect((await h.api("POST", "/api/projects/gibt-es-nicht/agent-secrets/FAKE_AGENT_TOKEN/test")).status).toBe(404);
    const g = await setup({ extraPlugins: ["agent-fake"] });
    const r = await g.api<{ error: { code: string } }>("POST", "/api/agent-secrets/FAKE_AGENT_TOKEN/test");
    expect([r.status, r.json.error.code]).toEqual([503, "secrets_unavailable"]);
  });

  it("Wert mit falscher Form: ok=false; Audit agent_secret.test nur mit Name und Bereich", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const value = token("form");
    await h.quine.vault.set("agents", "CODEX_AUTH_JSON", "kein-json-" + value, "system");
    expect((await h.api<Tested>("POST", "/api/agent-secrets/CODEX_AUTH_JSON/test")).json).toEqual({ ok: false, mode: "format" });
    const entries = (await audit(h)).filter((e) => e.action === "agent_secret.test");
    expect(entries.map((e) => [e.target.id, e.detail, e.result])).toEqual([["global/CODEX_AUTH_JSON", "Bereich global", "ok"]]);
    expect(auditText(h)).not.toContain(value);
  });
});

describe("Rechte auf allen Wegen", () => {
  it("nur Admin: Maintainer, Member, Viewer bekommen 403 (Lesen, Setzen, Löschen)", async () => {
    const r = await roleSetup({ extraPlugins: ["agent-fake"], env: { QUINE_BOOTSTRAP_ADMIN: "ada", QUINE_SECRETS_KEY: KEY } });
    const p = await r.h.project();
    const calls: [string, string, unknown][] = [
      ["GET", "/api/agent-secrets", undefined],
      ["PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a") }],
      ["DELETE", "/api/agent-secrets/FAKE_AGENT_TOKEN", undefined],
      ["PUT", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`, { value: token("a") }],
      ["DELETE", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`, undefined],
      ["POST", "/api/agent-secrets/FAKE_AGENT_TOKEN/test", undefined],
      ["POST", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN/test`, undefined],
    ];
    for (const role of ["maintainer", "member", "viewer"] as const) {
      for (const [m, path, body] of calls) expect([role, m, path, (await r.as[role](m, path, body)).status]).toEqual([role, m, path, 403]);
    }
    expect((await r.as.admin("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a") })).status).toBe(200);
    expect((await r.as.admin("GET", "/api/agent-secrets")).status).toBe(200);
    expect((await r.h.quine.vault.resolveWithVersion("agents", "FAKE_AGENT_TOKEN"))?.value).toBe(token("a"));
    // abgelehnte Versuche stehen im Audit-Log, ohne Wert
    expect(auditText(r.h)).not.toContain(token("a"));
  });

  it("Token mit eingeschränkter Rolle erreicht die Routen nicht; die Schreib-Routen stehen in der UI-Aktion configureAgentSecrets", async () => {
    expect(UI_ACTIONS.configureAgentSecrets).toEqual([
      "PUT /api/agent-secrets/:name",
      "DELETE /api/agent-secrets/:name",
      "PUT /api/projects/:id/agent-secrets/:name",
      "DELETE /api/projects/:id/agent-secrets/:name",
      "POST /api/agent-secrets/:name/test",
      "POST /api/projects/:id/agent-secrets/:name/test",
    ]);
    const r = await roleSetup({ extraPlugins: ["agent-fake"], env: { QUINE_BOOTSTRAP_ADMIN: "ada", QUINE_SECRETS_KEY: KEY } });
    const created = await r.as.admin<{ token: string }>("POST", "/api/api-tokens", { name: "begrenzt", role: "member" });
    expect(created.status).toBe(201);
    const bearer = { authorization: `Bearer ${created.json.token}` };
    // API-Tokens gelten nur für /mcp; die REST-Routen nehmen sie nicht an
    expect([401, 403]).toContain((await r.h.request("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("a") }, bearer)).status);
    expect([401, 403]).toContain((await r.h.request("GET", "/api/agent-secrets", undefined, bearer)).status);
    expect(await r.h.quine.vault.resolveWithVersion("agents", "FAKE_AGENT_TOKEN")).toBeUndefined();
  });

  it("MCP-Schreibwerkzeuge und Chat haben kein Werkzeug für Zugangsdaten", async () => {
    const { readFileSync: read, readdirSync: dir } = await import("node:fs");
    const root = join(__dirname, "..", "src");
    const files = [...dir(join(root, "mcp")).map((f) => join(root, "mcp", f)), ...dir(root).filter((f) => f.startsWith("chat")).map((f) => join(root, f))].filter((f) => f.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(3);
    for (const f of files) expect(read(f, "utf8"), f).not.toMatch(/agent[-_ ]?secret|agentSecrets|AGENTS_SCOPE/i);
  });

  it("der Worker-Endpunkt hängt nur am Worker-Token", async () => {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    const r = await h.worker("/jobs/x/agent-secret", { name: "CODEX_AUTH_JSON", value: "{}", version: 1 }, null);
    expect(r.status).toBe(401);
  });
});

describe("Rückgabe erneuerter Werte: POST /worker/jobs/:id/agent-secret", () => {
  async function prepared() {
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY } });
    await h.api("PATCH", "/api/settings", { "agentSecrets.enabled": true });
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, AGENTS("fake"));
    await h.task(p.id);
    const original = authJson(token("acc"), token("ref"));
    await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: original });
    await h.api("PUT", "/api/agent-secrets/FAKE_AGENT_TOKEN", { value: token("plain") });
    const claim = await h.claim({ kinds: ["plan"] }, CAPS);
    if (!claim) throw new Error("kein Claim");
    const give = (body: unknown, over: { lockToken?: string | null } = {}) =>
      h.request<{ applied?: boolean; version?: number; reason?: string; error?: { code: string; message: string } }>("POST", `/worker/jobs/${claim.job.id}/agent-secret`, body, {
        authorization: `Bearer ${TOKEN}`,
        ...((over.lockToken === undefined ? claim.job.lockToken : over.lockToken) === null ? {} : { "x-quine-lock-token": (over.lockToken ?? claim.job.lockToken) as string }),
      });
    return { h, p, claim, give, original };
  }

  it("übernimmt den neuen Wert mit der Version aus dem Claim; Audit agent_secret.refresh ohne Wert; Antwort no-store", async () => {
    const { h, give } = await prepared();
    const neu = authJson(token("acc2"), token("ref2"));
    const r = await give({ name: "CODEX_AUTH_JSON", value: neu, version: 1 });
    expect(r.json).toEqual({ applied: true, version: 2 });
    expect(r.res.headers.get("cache-control")).toBe("no-store");
    expect((await h.quine.vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))).toMatchObject({ value: neu, version: 2, updatedBy: expect.stringMatching(/^job:/) });
    const entries = (await audit(h)).filter((e) => e.action === "agent_secret.refresh");
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ target: { id: "global/CODEX_AUTH_JSON" }, result: "ok" });
    expect(entries[0]?.detail).toMatch(/Ergebnis applied/);
    expect(auditText(h)).not.toContain(token("acc2"));
    expect(auditText(h)).not.toContain(token("ref2"));
  });

  it("veraltete Version (inzwischen neuer Stand): verworfen, Audit vermerkt stale, der neuere Stand bleibt", async () => {
    const { h, give } = await prepared();
    const newer = authJson(token("neu"), token("neur"));
    await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: newer });
    const r = await give({ name: "CODEX_AUTH_JSON", value: authJson(token("acc2"), token("ref2")), version: 1 });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ applied: false, reason: "stale" });
    expect((await h.quine.vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.value).toBe(newer);
    const entry = (await audit(h)).find((e) => e.action === "agent_secret.refresh");
    expect(entry?.detail).toMatch(/Ergebnis stale/);
  });

  it("ungültiger Wert: 400, alter Wert bleibt, Audit rejected; der Wert steht nicht in der Antwort", async () => {
    const { h, give, original } = await prepared();
    const bad = ["kein json mit " + token("leak"), JSON.stringify({ tokens: { access_token: token("leak2") } }), authJson(token("a"), `${token("r")}${TOKEN}`)];
    for (const value of bad) {
      const fresh = await prepared();
      const r = await fresh.give({ name: "CODEX_AUTH_JSON", value, version: 1 });
      expect(r.status).toBe(400);
      expect(r.json.error?.code).toBe("agent_secret_invalid");
      expect(JSON.stringify(r.json)).not.toContain(token("leak"));
      expect(JSON.stringify(r.json)).not.toContain(TOKEN);
      expect((await fresh.h.quine.vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.value).toBe(original);
      const entry = (await audit(fresh.h)).find((e) => e.action === "agent_secret.refresh");
      expect(entry).toMatchObject({ result: "failed" });
      expect(entry?.detail).toMatch(/Ergebnis rejected/);
      expect(auditText(fresh.h)).not.toContain(token("leak"));
    }
    void h;
  });

  it("nur einmal je Lauf; nur ausgegebene rotierende Namen; falsche Version 400; ohne Sperr-Token 400; falsches Sperr-Token 409", async () => {
    const { give } = await prepared();
    const neu = authJson(token("acc2"), token("ref2"));
    expect((await give({ name: "FAKE_AGENT_TOKEN", value: token("x"), version: 1 })).json.error?.code).toBe("agent_secret_not_issued");
    expect((await give({ name: "UNBEKANNT", value: neu, version: 1 })).status).toBe(409);
    expect((await give({ name: "CODEX_AUTH_JSON", value: neu, version: 5 })).status).toBe(400);
    expect((await give({ name: "CODEX_AUTH_JSON", value: neu, version: 1, extra: true })).status).toBe(400);
    expect((await give({ name: "CODEX_AUTH_JSON", value: neu, version: 1 }, { lockToken: null })).status).toBe(400);
    expect((await give({ name: "CODEX_AUTH_JSON", value: neu, version: 1 }, { lockToken: "falsch" })).status).toBe(409);
    expect((await give({ name: "CODEX_AUTH_JSON", value: neu, version: 1 })).json).toEqual({ applied: true, version: 2 });
    const again = await give({ name: "CODEX_AUTH_JSON", value: authJson(token("acc3"), token("ref3")), version: 2 });
    expect(again.status).toBe(409);
    expect(again.json.error?.code).toBe("agent_secret_already_returned");
  });

  it("nach complete oder fail gibt es keine Rückgabe mehr", async () => {
    const { h, claim, give } = await prepared();
    await h.worker(`/jobs/${claim.job.id}/fail`, { lockToken: claim.job.lockToken, error: "x", retry: false });
    const r = await give({ name: "CODEX_AUTH_JSON", value: authJson(token("acc2"), token("ref2")), version: 1 });
    expect(r.status).toBeGreaterThanOrEqual(400);
    expect((await h.quine.vault.resolveWithVersion("agents", "CODEX_AUTH_JSON"))?.version).toBe(1);
  });

  it("ein Wert, der im Tresor gesetzt wird, während der Job läuft, macht die Rückgabe stale (auch nach Löschen und erneutem Setzen)", async () => {
    const { h, give } = await prepared();
    await h.api("DELETE", "/api/agent-secrets/CODEX_AUTH_JSON");
    await h.api("PUT", "/api/agent-secrets/CODEX_AUTH_JSON", { value: authJson(token("neu"), token("neur")) });
    const r = await give({ name: "CODEX_AUTH_JSON", value: authJson(token("acc2"), token("ref2")), version: 1 });
    expect(r.json).toEqual({ applied: false, reason: "stale" });
  });
});
