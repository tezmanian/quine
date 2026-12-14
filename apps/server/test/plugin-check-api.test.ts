import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginCheckResult } from "../src/plugin-check.js";
import { roleSetup } from "./roles-helpers.js";
import { setup, tempDir, type SetupOptions } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

/** `POST /api/plugins/<name>/check` (Entscheidung 0041, Baustein E): Route, Recht, Schalter, Audit, Verdrahtung */

const NAME = "@quine/plugin-scm-gitea";
const URL_ = `/api/plugins/${encodeURIComponent(NAME).replace("%40", "@").replace("%2F", "/")}/check`;
const TOKEN = ["tok", "en", Math.random().toString(36).slice(2, 12)].join("");

function fetchFake(calls: { url: string; method: string; auth: string | null }[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.href, method: init?.method ?? "GET", auth: new Headers(init?.headers).get("authorization") });
    const body = url.pathname.endsWith("/version") ? { version: "1.22.1" } : url.pathname.endsWith("/user") ? { login: "bot" } : [];
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
}

function options(calls: { url: string; method: string; auth: string | null }[], enabled: boolean, config: Record<string, unknown> = { baseUrl: "https://git.example.test" }): SetupOptions {
  const dataDir = tempDir();
  writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ [NAME]: config }));
  void enabled;
  return { config: { dataDir }, extraPlugins: ["gitea-check"], env: { GITEA_TOKEN: TOKEN }, pluginCheckFetch: fetchFake(calls) };
}

describe("POST /api/plugins/<name>/check", () => {
  it("Einstellung aus (Standard): Code disabled, kein Aufruf an die Instanz", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const h = await setup(options(calls, false));
    const r = await h.api<PluginCheckResult>("POST", URL_, {});
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: false, code: "disabled", name: NAME });
    expect(calls).toHaveLength(0);
  });

  it("Einstellung an: Test läuft mit baseUrl aus plugins.json und Token aus dem Secret; Body wird ignoriert; Audit ohne Token", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const h = await setup(options(calls, true));
    await h.quine.settings.update({ "pluginConnectionTest.enabled": true });
    const r = await h.api<PluginCheckResult>("POST", URL_, { baseUrl: "https://evil.example.test", token: "x", caFile: "/etc/passwd" });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, code: "ok", version: "1.22.1", user: "bot" });
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(new URL(c.url).host).toBe("git.example.test");
      expect(c.auth).toBe(`token ${TOKEN}`);
    }
    expect(JSON.stringify(r.json)).not.toContain(TOKEN);
    await h.quine.audit.flush();
    const entries = (await h.quine.audit.list({}, { limit: 50 })).entries;
    const entry = entries.find((e) => e.action === "plugin.check");
    expect(entry).toMatchObject({ target: { type: "plugin", id: NAME }, result: "ok" });
    expect(JSON.stringify(entries)).not.toContain(TOKEN);
    expect(JSON.stringify(entries)).not.toContain("evil.example.test");
  });

  it("ohne baseUrl: not_configured; ohne Secret: secret_missing", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const a = await setup(options(calls, true, {}));
    await a.quine.settings.update({ "pluginConnectionTest.enabled": true });
    expect((await a.api<PluginCheckResult>("POST", URL_, {})).json.code).toBe("not_configured");
    const b = await setup({ ...options(calls, true), env: {} });
    await b.quine.settings.update({ "pluginConnectionTest.enabled": true });
    expect((await b.api<PluginCheckResult>("POST", URL_, {})).json.code).toBe("secret_missing");
    expect(calls).toHaveLength(0);
  });

  it("unbekanntes Plugin: 404; nicht unterstütztes Plugin: 400 unsupported_plugin", async () => {
    const h = await setup(options([], true));
    expect((await h.api("POST", "/api/plugins/@quine/plugin-gibt-es-nicht/check", {})).status).toBe(404);
    const other = await h.api<{ error: { code: string } }>("POST", "/api/plugins/@quine/plugin-storage-sqlite/check", {});
    expect(other.status).toBe(400);
    expect(other.json.error.code).toBe("unsupported_plugin");
  });

  it("Recht plugins.manage: Maintainer und Mitglied bekommen 403, Admin darf; der Aufruf bleibt ohne Folgen", async () => {
    const calls: { url: string; method: string; auth: string | null }[] = [];
    const base = options(calls, true);
    const r = await roleSetup({ ...base, env: { ...base.env, QUINE_BOOTSTRAP_ADMIN: "ada" } });
    await r.h.quine.settings.update({ "pluginConnectionTest.enabled": true });
    for (const who of ["maintainer", "member", "viewer"] as const) {
      expect((await r.as[who]("POST", URL_, {})).status).toBe(403);
    }
    expect(calls).toHaveLength(0);
    expect((await r.as.admin<PluginCheckResult>("POST", URL_, {})).json.code).toBe("ok");
  });
});
