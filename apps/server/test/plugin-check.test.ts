import { describe, expect, it } from "vitest";
import { checkPluginConnection, parseBaseUrl, PLUGIN_CHECK_CODES, type PluginCheckInput, type PluginCheckResult } from "../src/plugin-check.js";

/** Verbindungstest der Plugins für Gitea und GitLab (Entscheidung 0041, Baustein E) mit gefaktem fetch. */

// Beispiel-Token nur zur Laufzeit zusammengesetzt
const TOKEN = ["tok", "en", Math.random().toString(36).slice(2, 12)].join("");
const BASE = "https://git.example.test";

type Answer = { status?: number; body?: unknown; raw?: string; throws?: unknown; headers?: Record<string, string> };
interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  redirect: string | undefined;
}

function fakeFetch(routes: Record<string, Answer>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url, method: init?.method ?? "GET", headers, redirect: init?.redirect });
    const path = new URL(url).pathname + new URL(url).search;
    const answer = routes[path] ?? { status: 404, body: { message: "nope" } };
    if (answer.throws !== undefined) throw answer.throws;
    return new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: answer.headers ?? {} });
  };
  return { fetch: impl as typeof fetch, calls };
}

const GITEA = "@quine/plugin-scm-gitea";
const GITEA_TRACKER = "@quine/plugin-tracker-gitea-issues";
const GITLAB_TRACKER = "@quine/plugin-tracker-gitlab-issues";
const GITLAB = "@quine/plugin-scm-gitlab";
const input = (name: string, over: Partial<PluginCheckInput> = {}): PluginCheckInput => ({ name, config: { baseUrl: BASE }, secretNames: ["TOKEN_VAR"], enabled: true, ...over });
const giteaOk = (): Record<string, Answer> => ({
  "/api/v1/version": { body: { version: "1.22.1" } },
  "/api/v1/user": { body: { login: "quine-bot" } },
  "/api/v1/repos/search?limit=1": { body: [] },
  "/api/v1/repos/issues/search?limit=1": { body: [] },
});
const gitlabOk = (): Record<string, Answer> => ({
  "/api/v4/version": { body: { version: "17.4.2", revision: "abc" } },
  "/api/v4/user": { body: { username: "quine-bot" } },
  "/api/v4/personal_access_tokens/self": { body: { scopes: ["api", "read_user"] } },
});

async function run(name: string, routes: Record<string, Answer>, over: Partial<PluginCheckInput> = {}, extra: { secret?: string | undefined; timeoutMs?: number; logs?: unknown[] } = {}) {
  const f = fakeFetch(routes);
  const secret = "secret" in extra ? extra.secret : TOKEN;
  const logs = extra.logs ?? [];
  const result = await checkPluginConnection(
    { secret: () => secret, fetch: f.fetch, ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}), log: { info: (m: string, f2?: Record<string, unknown>) => void logs.push([m, f2]) }, clock: () => 0 },
    input(name, over),
  );
  return { result, calls: f.calls, logs };
}
const statusOf = (r: PluginCheckResult, id: string): string | undefined => r.checks.find((c) => c.id === id)?.status;

describe("Gitea", () => {
  it("ok: Version, Benutzer, Rechte; Token nur im Header zum Host der baseUrl", async () => {
    const { result, calls } = await run(GITEA, giteaOk());
    expect(result).toMatchObject({ name: GITEA, ok: true, code: "ok", version: "1.22.1", user: "quine-bot" });
    expect(result.checks.map((c) => [c.id, c.status])).toEqual([["reachable", "ok"], ["version", "ok"], ["token", "ok"], ["rights", "ok"]]);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/v1/version", "/api/v1/user", "/api/v1/repos/search"]);
    for (const c of calls) {
      expect(c.method).toBe("GET");
      expect(c.redirect).toBe("manual");
      expect(new URL(c.url).origin).toBe(BASE);
      expect(c.headers["authorization"]).toBe(`token ${TOKEN}`);
      expect(c.url).not.toContain(TOKEN);
    }
  });

  it("Tracker prüft das Recht für Issues; baseUrl mit Pfad bleibt erhalten", async () => {
    const { result, calls } = await run(GITEA_TRACKER, giteaOk(), { config: { baseUrl: `${BASE}/gitea/` } }, {});
    expect(result.code).toBe("not_found"); // Pfad /gitea/api/v1 ist in den Routen nicht vorhanden
    expect(calls[0]?.url).toBe(`${BASE}/gitea/api/v1/version`);
    const ok = await run(GITEA_TRACKER, giteaOk());
    expect(ok.calls.at(-1)?.url).toContain("/api/v1/repos/issues/search?limit=1");
    expect(ok.result.code).toBe("ok");
  });

  it("Forgejo wird an der Versionszeichenkette erkannt", async () => {
    const { result } = await run(GITEA, { ...giteaOk(), "/api/v1/version": { body: { version: "8.0.0+gitea-1.22.0 forgejo" } } });
    expect(result.ok).toBe(true);
    expect(result.checks.find((c) => c.id === "version")?.text).toContain("Forgejo");
  });

  it("401: Token ungültig", async () => {
    const { result } = await run(GITEA, { "/api/v1/version": { body: { version: "1.22.1" } }, "/api/v1/user": { status: 401, body: { message: "bad" } } });
    expect(result).toMatchObject({ ok: false, code: "unauthorized" });
    expect(statusOf(result, "token")).toBe("failed");
    expect(statusOf(result, "rights")).toBe("skipped");
  });

  it("403 beim Rechte-Test: fehlender Scope", async () => {
    const { result } = await run(GITEA, { ...giteaOk(), "/api/v1/repos/search?limit=1": { status: 403, body: { message: "token does not have scope" } } });
    expect(result).toMatchObject({ ok: false, code: "insufficient_scope" });
    expect(result.checks.find((c) => c.id === "rights")?.text).toContain("read:repository");
  });

  it("403 bei /user ist nur ein Hinweis (nicht prüfbar), kein Fehler", async () => {
    const { result } = await run(GITEA, { ...giteaOk(), "/api/v1/user": { status: 403 } });
    expect(result.code).toBe("ok");
    expect(statusOf(result, "token")).toBe("unknown");
  });

  it("404 bei /version: keine Gitea-API unter der baseUrl; HTML mit 200 ebenso", async () => {
    expect((await run(GITEA, {})).result).toMatchObject({ ok: false, code: "not_found" });
    expect((await run(GITEA, { "/api/v1/version": { raw: "<html>Willkommen</html>" } })).result.code).toBe("not_found");
  });

  it("zu große Antwort wird nicht gelesen", async () => {
    expect((await run(GITEA, { "/api/v1/version": { raw: "x".repeat(200_000) } })).result.code).toBe("not_found");
  });

  it("Netzfehler, TLS-Fehler, Zeitlimit", async () => {
    expect((await run(GITEA, { "/api/v1/version": { throws: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }) } })).result.code).toBe("unreachable");
    const tls = await run(GITEA, { "/api/v1/version": { throws: Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }) }) } });
    expect(tls.result).toMatchObject({ ok: false, code: "tls_error" });
    const timeout = await run(GITEA, { "/api/v1/version": { throws: Object.assign(new Error("The operation was aborted"), { name: "TimeoutError" }) } });
    expect(timeout.result.code).toBe("timeout");
  });

  it("echtes Zeitlimit: eine hängende Antwort bricht ab", async () => {
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "TimeoutError" }))))) as unknown as typeof fetch;
    const result = await checkPluginConnection({ secret: () => TOKEN, fetch: hanging, timeoutMs: 20 }, input(GITEA));
    expect(result.code).toBe("timeout");
  });

  it("Weiterleitung wird nicht verfolgt (Fehler, kein zweiter Aufruf)", async () => {
    const { result, calls } = await run(GITEA, { "/api/v1/version": { status: 302, headers: { location: "https://evil.example.test/steal" } } });
    expect(result).toMatchObject({ ok: false, code: "redirect" });
    expect(calls).toHaveLength(1);
  });
});

describe("GitLab", () => {
  it("ok: Version, Benutzer, Scope api", async () => {
    const { result, calls } = await run(GITLAB, gitlabOk());
    expect(result).toMatchObject({ ok: true, code: "ok", version: "17.4.2", user: "quine-bot" });
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/v4/version", "/api/v4/user", "/api/v4/personal_access_tokens/self"]);
    for (const c of calls) expect(c.headers["private-token"]).toBe(TOKEN);
  });

  it("Tracker-Plugin (tracker-gitlab-issues): dieselbe Prüfung mit PRIVATE-TOKEN, Scope api nötig", async () => {
    const { result, calls } = await run(GITLAB_TRACKER, gitlabOk());
    expect(result).toMatchObject({ name: GITLAB_TRACKER, ok: true, code: "ok", version: "17.4.2", user: "quine-bot" });
    for (const c of calls) expect(c.headers["private-token"]).toBe(TOKEN);
    const weak = await run(GITLAB_TRACKER, { ...gitlabOk(), "/api/v4/personal_access_tokens/self": { body: { scopes: ["read_api"] } } });
    expect(weak.result).toMatchObject({ ok: false, code: "insufficient_scope" });
  });

  it("nur read_api: Scope fehlt", async () => {
    const { result } = await run(GITLAB, { ...gitlabOk(), "/api/v4/personal_access_tokens/self": { body: { scopes: ["read_api"] } } });
    expect(result).toMatchObject({ ok: false, code: "insufficient_scope" });
  });

  it("403 bei /version nur Hinweis; Projekt-Token (404 bei self): Rechte nicht prüfbar", async () => {
    const { result } = await run(GITLAB, { ...gitlabOk(), "/api/v4/version": { status: 403 }, "/api/v4/personal_access_tokens/self": { status: 404 } });
    expect(result.code).toBe("ok");
    expect(statusOf(result, "version")).toBe("unknown");
    expect(statusOf(result, "rights")).toBe("unknown");
    expect(result.version).toBeUndefined();
  });

  it("401 bei /version: Token ungültig", async () => {
    expect((await run(GITLAB, { "/api/v4/version": { status: 401 } })).result.code).toBe("unauthorized");
  });
});

describe("Konfiguration", () => {
  it("nicht unterstütztes Plugin, ausgeschaltet, fehlende baseUrl, ungültige baseUrl, fehlendes Secret", async () => {
    const none = await run("@quine/plugin-agent-claude-code", giteaOk());
    expect(none.result.code).toBe("unsupported_plugin");
    expect(none.calls).toHaveLength(0);
    const off = await run(GITEA, giteaOk(), { enabled: false });
    expect(off.result.code).toBe("disabled");
    expect(off.calls).toHaveLength(0);
    expect((await run(GITEA, giteaOk(), { config: {} })).result.code).toBe("not_configured");
    for (const bad of ["ftp://x.test", "http://git.example.test", "https://u:p@git.example.test", "https://git.example.test/?a=1", "kein url"]) {
      const r = await run(GITEA, giteaOk(), { config: { baseUrl: bad } });
      expect([bad, r.result.code]).toEqual([bad, "invalid_url"]);
      expect(r.calls).toHaveLength(0);
    }
    const missing = await run(GITEA, giteaOk(), {}, { secret: undefined });
    expect(missing.result.code).toBe("secret_missing");
    expect(missing.calls).toHaveLength(0);
    expect((await run(GITEA, giteaOk(), {}, { secret: "" })).result.code).toBe("secret_missing");
  });

  it("Codes sind eine feste Liste und jeder Code hat einen Text", async () => {
    expect(PLUGIN_CHECK_CODES).toEqual([...PLUGIN_CHECK_CODES].sort());
    for (const code of ["disabled", "not_configured", "invalid_url", "secret_missing", "unsupported_plugin"]) expect(PLUGIN_CHECK_CODES).toContain(code);
  });

  it("baseUrl-Regeln gleichen denen des Gitea-Plugins (Spiegel)", async () => {
    const plugin = (await import("../../../plugins/scm-gitea/src/client.js")) as { parseBaseUrl: (v: unknown, e: (m: string) => Error) => URL };
    const cases = ["https://git.example.org", "https://git.example.org/", "https://git.example.org/gitea/", "http://localhost:3000", "http://127.0.0.1", "http://git.example.org", "ftp://x.test", "https://u:p@x.test", "https://x.test/?q=1", "https://x.test/#a", "nope", "  https://x.test  "];
    for (const value of cases) {
      let theirs: string | undefined;
      try {
        theirs = plugin.parseBaseUrl(value, (m) => new Error(m)).href;
      } catch {
        theirs = undefined;
      }
      expect([value, parseBaseUrl(value)?.href]).toEqual([value, theirs]);
    }
  });
});

describe("Sicherheit", () => {
  it("das Token steht weder im Ergebnis noch im Log, auch wenn die Instanz es zurückspiegelt", async () => {
    const b64 = Buffer.from(TOKEN).toString("base64");
    const routes = {
      ...giteaOk(),
      "/api/v1/version": { body: { version: `1.22 ${TOKEN}` } },
      "/api/v1/user": { body: { login: `u-${TOKEN}-${b64}` } },
    };
    const { result, logs } = await run(GITEA, routes);
    const all = JSON.stringify([result, logs]);
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(b64);
    const failed = await run(GITEA, { "/api/v1/version": { throws: new Error(`connect failed with ${TOKEN}`) } }, {}, { logs });
    expect(JSON.stringify([failed.result, logs])).not.toContain(TOKEN);
  });

  it("Roh-Antworten der Instanz erscheinen nicht im Ergebnis; fremde Zeichen in Version und Benutzer fallen weg", async () => {
    const { result } = await run(GITEA, { ...giteaOk(), "/api/v1/user": { status: 401, body: { message: "<script>alert(1)</script> geheimer Text" } } });
    expect(JSON.stringify(result)).not.toContain("geheimer Text");
    const evil = await run(GITEA, { ...giteaOk(), "/api/v1/version": { body: { version: "<img src=x onerror=alert(1)>1.0" } } });
    expect(evil.result.version).not.toMatch(/[<>=()]/);
  });

  it("Log: nur Plugin, Code und Dauer", async () => {
    const { logs } = await run(GITEA, giteaOk());
    expect(logs).toEqual([["Plugin-Verbindungstest", { plugin: GITEA, code: "ok", dauerMs: 0 }]]);
  });

  it("nur GET, nur Host der baseUrl, auch bei Fehlern", async () => {
    const all = [...(await run(GITEA, giteaOk())).calls, ...(await run(GITLAB, gitlabOk())).calls, ...(await run(GITEA, { "/api/v1/user": { status: 403 }, ...giteaOk() })).calls];
    expect(all.length).toBeGreaterThan(5);
    for (const c of all) {
      expect(c.method).toBe("GET");
      expect(new URL(c.url).host).toBe("git.example.test");
    }
  });
});
