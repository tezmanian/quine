import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TOKEN, setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "ab".repeat(32);
const WORKER = TOKEN;
/** Beispielwerte nur zur Laufzeit zusammensetzen */
const token = (tag: string) => ["tok", tag, "y".repeat(24)].join("-");
const authJson = (access: string, refresh: string) => JSON.stringify({ tokens: { access_token: access, refresh_token: refresh } });
const CAPS = "ci-hold,agent-secrets";

async function prepare(options: { key?: string | null; enable?: boolean; plugin?: string } = {}) {
  const h = await setup({ extraPlugins: ["agent-fake", "agent-other"], env: options.key === null ? {} : { QUINE_SECRETS_KEY: options.key ?? KEY } });
  if (options.enable !== false) expect((await h.api("PATCH", "/api/settings", { "agentSecrets.enabled": true })).status).toBe(200);
  const p = await h.project();
  const plugin = options.plugin ?? "fake";
  await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner", plugin }, { id: "implementer", role: "implementer", plugin }, { id: "reviewer", role: "reviewer", plugin }] });
  await h.task(p.id);
  return { h, p };
}
const setAgent = async (h: Harness, name: string, value: string, projectId?: string) =>
  expect((await h.api("PUT", projectId ? `/api/projects/${projectId}/agent-secrets/${name}` : `/api/agent-secrets/${name}`, { value })).status).toBe(200);

describe("Claim: Zugangsdaten der Agenten", () => {
  it("Einstellung aus (Standard): kein Feld im Claim, auch mit Wert im Tresor", async () => {
    const { h } = await prepare({ enable: false });
    await setAgent(h, "FAKE_AGENT_TOKEN", token("a"));
    const claim = await h.claim({ kinds: ["plan"] }, CAPS);
    expect(claim?.agentOptions.plugin).toBe("fake");
    expect(claim).not.toHaveProperty("agentSecrets");
    expect(claim).not.toHaveProperty("agentSecretsSkipped");
  });

  it("an: nur die deklarierten Namen des Plugins dieses Jobs, mit Version, Bereich und rotating; keine anderen Tresorwerte", async () => {
    const { h, p } = await prepare();
    await setAgent(h, "FAKE_AGENT_TOKEN", token("global"));
    await setAgent(h, "OTHER_AGENT_TOKEN", token("fremd")); // anderes Plugin
    await setAgent(h, "CODEX_AUTH_JSON", authJson(token("acc"), token("ref")));
    // normales Projekt-Geheimnis (MCP) und globales Geheimnis gehen nie mit
    expect((await h.api("PUT", `/api/secrets/${p.id}/gh-token`, { value: token("mcp") })).status).toBe(200);
    expect((await h.api("PUT", "/api/secrets/global/glob", { value: token("glob") })).status).toBe(200);
    const claim = await h.claim({ kinds: ["plan"] }, CAPS);
    const grants = (claim as unknown as { agentSecrets: { name: string; value: string; version: number; scope: string; rotating: boolean }[] }).agentSecrets;
    expect(grants.map((g) => [g.name, g.version, g.scope, g.rotating])).toEqual([
      ["FAKE_AGENT_TOKEN", 1, "global", false],
      ["CODEX_AUTH_JSON", 1, "global", true],
    ]);
    expect(grants[0]?.value).toBe(token("global"));
    const text = JSON.stringify(claim);
    for (const fremd of [token("fremd"), token("mcp"), token("glob")]) expect(text).not.toContain(fremd);
  });

  it("Überschreibung je Projekt geht vor global; ein Löschen fällt zurück", async () => {
    const { h, p } = await prepare();
    await setAgent(h, "FAKE_AGENT_TOKEN", token("global"));
    await setAgent(h, "FAKE_AGENT_TOKEN", token("projekt"), p.id);
    const claim = await h.claim({ kinds: ["plan"] }, CAPS);
    expect((claim as unknown as { agentSecrets: { value: string; scope: string }[] }).agentSecrets[0]).toMatchObject({ value: token("projekt"), scope: "project" });
    expect((await h.api("DELETE", `/api/projects/${p.id}/agent-secrets/FAKE_AGENT_TOKEN`)).status).toBe(204);
    await h.task(p.id, { title: "Zweite" });
    const again = await h.claim({ kinds: ["plan"] }, CAPS);
    expect((again as unknown as { agentSecrets: { value: string; scope: string }[] }).agentSecrets[0]).toMatchObject({ value: token("global"), scope: "global" });
  });

  it("ohne Fähigkeit des Workers oder ohne Schlüssel: kein Feld", async () => {
    const { h } = await prepare();
    await setAgent(h, "FAKE_AGENT_TOKEN", token("a"));
    expect(await h.claim({ kinds: ["plan"] }, "ci-hold")).not.toHaveProperty("agentSecrets");
    const none = await prepare({ key: null });
    expect(await none.h.claim({ kinds: ["plan"] }, CAPS)).not.toHaveProperty("agentSecrets");
  });

  it("Antwort ist no-store; Wert steht nur im Claim, nicht in Log, Audit, run-agent.json oder Ereignissen", async () => {
    const lines: string[] = [];
    const logger = { debug: (m: string, x?: unknown) => lines.push(m + JSON.stringify(x ?? {})), info: (m: string, x?: unknown) => lines.push(m + JSON.stringify(x ?? {})), warn: (m: string, x?: unknown) => lines.push(m + JSON.stringify(x ?? {})), error: (m: string, x?: unknown) => lines.push(m + JSON.stringify(x ?? {})) };
    const h = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY }, logger });
    await h.api("PATCH", "/api/settings", { "agentSecrets.enabled": true });
    const p = await h.project();
    await h.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner", plugin: "fake" }, { id: "implementer", role: "implementer", plugin: "fake" }, { id: "reviewer", role: "reviewer", plugin: "fake" }] });
    await h.task(p.id);
    const value = token("geheim");
    await setAgent(h, "FAKE_AGENT_TOKEN", value);
    const res = await h.request("POST", "/worker/claim", { kinds: ["plan"] }, { authorization: `Bearer ${WORKER}`, "x-quine-capabilities": CAPS });
    expect(res.status).toBe(200);
    expect(res.res.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(res.json)).toContain(value);
    await h.quine.audit.flush();
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const e of readdirSync(dir, { withFileTypes: true })) (e.isDirectory() ? walk : (f: string) => files.push(f))(join(dir, e.name));
    };
    walk(h.dataDir);
    for (const f of files.filter((x) => !x.endsWith("secrets.json") && !/\.(sqlite|db)/.test(x))) expect(readFileSync(f, "utf8"), f).not.toContain(value);
    expect(lines.join("\n")).not.toContain(value);
    expect(JSON.stringify(h.events)).not.toContain(value);
  });

  it("Transport: fremdes http ⇒ nichts ausgegeben, Hinweis nennt nur den Namen; https und Compose-Name ⇒ ausgegeben", async () => {
    const { h } = await prepare();
    const value = token("a");
    await setAgent(h, "FAKE_AGENT_TOKEN", value);
    const call = (url: string, headers: Record<string, string> = {}) => h.request<Record<string, unknown>>("POST", url, { kinds: ["plan"] }, { authorization: `Bearer ${WORKER}`, "x-quine-capabilities": CAPS, ...headers });
    // fremdes http: Job wird trotzdem vergeben (der Worker nimmt .env), aber ohne Wert
    const plain = await call("/worker/claim", { host: "quine.example.org" });
    expect(plain.status).toBe(200);
    expect(plain.json).not.toHaveProperty("agentSecrets");
    expect(plain.json["agentSecretsSkipped"]).toEqual([{ name: "FAKE_AGENT_TOKEN", reason: "transport" }]);
    expect(JSON.stringify(plain.json)).not.toContain(value);
  });

  it("Transport: https laut URL, Compose-Dienstname und trustProxy mit X-Forwarded-Proto", async () => {
    for (const [url, headers, expected] of [
      ["https://quine.example.org/worker/claim", { host: "quine.example.org" }, true],
      ["http://server:3001/worker/claim", { host: "server:3001" }, true],
      ["http://quine.example.org/worker/claim", { host: "quine.example.org", "x-forwarded-proto": "https" }, false], // ohne trustProxy ohne Wirkung
      ["http://localhost:3001/worker/claim", { host: "localhost:3001" }, true], // ohne Proxy-Header: Loopback
      ["http://localhost:3001/worker/claim", { host: "localhost:3001", "x-forwarded-for": "203.0.113.5" }, false], // Proxy mit Host localhost, ohne trustProxy
      ["http://server:3001/worker/claim", { host: "server:3001", "x-forwarded-proto": "https" }, false],
    ] as const) {
      const { h } = await prepare();
      await setAgent(h, "FAKE_AGENT_TOKEN", token("a"));
      const r = await h.request<Record<string, unknown>>("POST", url, { kinds: ["plan"] }, { authorization: `Bearer ${WORKER}`, "x-quine-capabilities": CAPS, ...headers });
      expect(r.json["agentSecrets"] !== undefined, url).toBe(expected);
    }
    const proxied = await setup({ extraPlugins: ["agent-fake"], env: { QUINE_SECRETS_KEY: KEY, QUINE_TRUST_PROXY: "1" }, config: { trustProxy: true } });
    await proxied.api("PATCH", "/api/settings", { "agentSecrets.enabled": true });
    const p = await proxied.project();
    await proxied.api("PUT", `/api/projects/${p.id}/agents`, { agents: [{ id: "planner", role: "planner", plugin: "fake" }, { id: "implementer", role: "implementer", plugin: "fake" }, { id: "reviewer", role: "reviewer", plugin: "fake" }] });
    await proxied.task(p.id);
    await proxied.task(p.id, { title: "Zweite" });
    await setAgent(proxied, "FAKE_AGENT_TOKEN", token("a"));
    const headers = { authorization: `Bearer ${WORKER}`, "x-quine-capabilities": CAPS, host: "quine.example.org", "x-forwarded-for": "203.0.113.5" };
    const plain = await proxied.request<Record<string, unknown>>("POST", "/worker/claim", { kinds: ["plan"] }, { ...headers, "x-forwarded-proto": "http" });
    expect(plain.json["agentSecrets"]).toBeUndefined();
    const secure = await proxied.request<Record<string, unknown>>("POST", "/worker/claim", { kinds: ["plan"] }, { ...headers, "x-forwarded-proto": "https" });
    expect(plain.status).toBe(200);
    expect(secure.json["agentSecrets"]).toHaveLength(1);
  });

  it("Sperre je Zugang: der zweite Job bekommt den rotierenden Wert nicht, nach complete wieder", async () => {
    const { h, p } = await prepare();
    await h.task(p.id, { title: "Zweite" });
    await setAgent(h, "CODEX_AUTH_JSON", authJson(token("acc"), token("ref")));
    const first = await h.claim({ kinds: ["plan"] }, CAPS);
    const second = await h.claim({ kinds: ["plan"] }, CAPS);
    expect(first).toHaveProperty("agentSecrets");
    expect(second).toBeDefined();
    expect(second).not.toHaveProperty("agentSecrets");
    expect((second as unknown as { agentSecretsSkipped: unknown[] }).agentSecretsSkipped).toEqual([{ name: "CODEX_AUTH_JSON", reason: "busy" }]);
    const done = await h.worker(`/jobs/${first?.job.id}/fail`, { lockToken: first?.job.lockToken, error: "x", retry: false });
    expect(done.status).toBe(200);
    await h.task(p.id, { title: "Dritte" });
    const third = await h.claim({ kinds: ["plan"] }, CAPS);
    expect(third).toHaveProperty("agentSecrets");
  });
});
