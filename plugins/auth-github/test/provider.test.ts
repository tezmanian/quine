import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { AuthError, GithubAuthProvider, challengeFor, deriveVerifier } from "../src/index.js";

const CLIENT_ID = "Iv1.client_id_test";
const CLIENT_SECRET = "client_secret_geheim_123";
const TOKEN = "gho_geheimes_access_token_456";
const CODE = "code_abc_789";
const CB = "http://quine.lan:3000/auth/callback/github";
const STATE = "state-fuer-test";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Seen {
  method: string;
  url: string;
  auth: string | null;
  body: Record<string, unknown> | undefined;
}
const seen: Seen[] = [];
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  server.resetHandlers();
  seen.length = 0;
  vi.restoreAllMocks();
});
afterAll(() => server.close());

async function record(request: Request): Promise<void> {
  const text = await request.clone().text();
  seen.push({ method: request.method, url: request.url, auth: request.headers.get("authorization"), body: text === "" ? undefined : JSON.parse(text) });
}

function provider(config: Record<string, unknown> = {}, secrets: Record<string, string | undefined> = { GITHUB_OAUTH_CLIENT_ID: CLIENT_ID, GITHUB_OAUTH_CLIENT_SECRET: CLIENT_SECRET }, log: Logger = quiet) {
  return new GithubAuthProvider({ secrets: async (n) => secrets[n], config, log });
}

const tokenOk = () =>
  http.post("https://github.com/login/oauth/access_token", async ({ request }) => {
    await record(request);
    return HttpResponse.json({ access_token: TOKEN, token_type: "bearer", scope: "read:user" });
  });
const userOk = (over: Record<string, unknown> = {}) =>
  http.get("https://api.github.com/user", async ({ request }) => {
    await record(request);
    return HttpResponse.json({ id: 583231, login: "octocat", name: "The Octocat", email: "octo@example.test", avatar_url: "https://avatars.test/u/583231", ...over });
  });
const complete = (p: GithubAuthProvider, input: Record<string, string> = { code: CODE, state: STATE }) => p.complete(input, { callbackUrl: CB, expectedState: STATE });

describe("start", () => {
  it("kind ist \"redirect\" und stimmt mit dem kind aus start überein", async () => {
    const p = provider();
    expect(p.kind).toBe("redirect");
    expect((await p.start({ callbackUrl: CB })).kind).toBe(p.kind);
  });

  it("baut die Weiterleitung mit client_id, redirect_uri, Scope read:user, state und S256-Challenge", async () => {
    const r = await provider().start({ callbackUrl: CB });
    if (r.kind !== "redirect") throw new Error("redirect erwartet");
    const u = new URL(r.url);
    expect(`${u.origin}${u.pathname}`).toBe("https://github.com/login/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(u.searchParams.get("redirect_uri")).toBe(CB);
    expect(u.searchParams.get("scope")).toBe("read:user");
    expect(u.searchParams.get("state")).toBe(r.state);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(r.url).not.toContain(CLIENT_SECRET);
  });

  it("die Challenge passt zum Verifier, der aus dem state neu berechnet wird", async () => {
    const r = await provider().start({ callbackUrl: CB });
    if (r.kind !== "redirect") throw new Error("redirect erwartet");
    expect(new URL(r.url).searchParams.get("code_challenge")).toBe(challengeFor(deriveVerifier(CLIENT_SECRET, r.state)));
  });

  it("mit nicht-leerem allowedGroups zusätzlich read:org; mit leerem nicht", async () => {
    const a = await provider({ allowedGroups: ["acme"] }).start({ callbackUrl: CB });
    const b = await provider({ allowedGroups: [] }).start({ callbackUrl: CB });
    if (a.kind !== "redirect" || b.kind !== "redirect") throw new Error("redirect erwartet");
    expect(new URL(a.url).searchParams.get("scope")).toBe("read:user read:org");
    expect(new URL(b.url).searchParams.get("scope")).toBe("read:user");
  });

  it("der state ist zufällig und einmalig (32 Byte, base64url)", async () => {
    const p = provider();
    const states = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const r = await p.start({ callbackUrl: CB });
      if (r.kind !== "redirect") throw new Error("redirect erwartet");
      expect(r.state).toMatch(/^[A-Za-z0-9_-]{43}$/);
      states.add(r.state);
    }
    expect(states.size).toBe(20);
  });

  it("hat keine Nebenwirkung: kein Netzaufruf (msw meldet jeden), kein Log; funktioniert mit der Platzhalter-Adresse", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const log: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const r = await provider({}, undefined, log).start({ callbackUrl: "http://localhost:3000/auth/callback/github" });
    expect(r.kind).toBe("redirect");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(seen).toHaveLength(0);
    for (const fn of Object.values(log)) expect(fn).not.toHaveBeenCalled();
  });

  it("ohne Secrets: AuthError ohne Secret-Werte", async () => {
    await expect(provider({}, {}).start({ callbackUrl: CB })).rejects.toThrow(AuthError);
    await expect(provider({}, { GITHUB_OAUTH_CLIENT_ID: CLIENT_ID }).start({ callbackUrl: CB })).rejects.toThrow(/GITHUB_OAUTH_CLIENT_SECRET/);
  });
});

describe("complete", () => {
  it("tauscht den Code (mit code_verifier aus dem state) und liefert die Identität mit numerischer ID", async () => {
    server.use(tokenOk(), userOk());
    const id = await complete(provider());
    expect(id).toEqual({ provider: "github", subject: "583231", login: "octocat", name: "The Octocat", email: "octo@example.test", avatarUrl: "https://avatars.test/u/583231" });
    expect(id.groups).toBeUndefined();
    const ex = seen[0];
    expect(ex?.body).toEqual({ client_id: CLIENT_ID, client_secret: CLIENT_SECRET, code: CODE, redirect_uri: CB, code_verifier: deriveVerifier(CLIENT_SECRET, STATE) });
    expect(seen[1]?.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("umbenannter Login: gleiche subject", async () => {
    server.use(tokenOk(), userOk({ login: "neuer-name" }));
    const id = await complete(provider());
    expect(id.subject).toBe("583231");
    expect(id.login).toBe("neuer-name");
  });

  it("optionale Felder fehlen: nur subject und login", async () => {
    server.use(tokenOk(), userOk({ name: null, email: null, avatar_url: undefined }));
    const id = await complete(provider());
    expect(id).toEqual({ provider: "github", subject: "583231", login: "octocat" });
  });

  it("mit allowedGroups: Organisationen mit Paginierung als groups", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ login: `org${i}` }));
    server.use(
      tokenOk(),
      userOk(),
      http.get("https://api.github.com/user/orgs", async ({ request }) => {
        await record(request);
        const u = new URL(request.url);
        expect(u.searchParams.get("per_page")).toBe("100");
        return HttpResponse.json(u.searchParams.get("page") === "1" ? page1 : [{ login: "acme" }]);
      }),
    );
    const id = await complete(provider({ allowedGroups: ["acme"] }));
    expect(id.groups).toHaveLength(101);
    expect(id.groups?.[0]).toBe("org0");
    expect(id.groups?.[100]).toBe("acme");
    expect(seen.filter((s) => s.url.includes("/user/orgs"))).toHaveLength(2);
  });

  it("ohne allowedGroups (kein read:org) kein Aufruf von /user/orgs", async () => {
    server.use(tokenOk(), userOk());
    await complete(provider());
    expect(seen.some((s) => s.url.includes("/user/orgs"))).toBe(false);
  });

  it.each([
    ["fehlender state", { code: CODE }],
    ["falscher state", { code: CODE, state: "anderer" }],
  ])("%s: AuthError ohne Netzaufruf", async (_n, input) => {
    await expect(complete(provider(), input)).rejects.toThrow(AuthError);
    expect(seen).toHaveLength(0);
  });

  it("fehlendes expectedState: AuthError", async () => {
    await expect(provider().complete({ code: CODE, state: STATE }, { callbackUrl: CB })).rejects.toThrow(/state/);
  });

  it("error=access_denied: AuthError mit deutscher Meldung", async () => {
    await expect(complete(provider(), { error: "access_denied", state: STATE })).rejects.toThrow(/abgebrochen oder abgelehnt/);
  });

  it("fehlender oder zu langer Code: AuthError", async () => {
    await expect(complete(provider(), { state: STATE })).rejects.toThrow(/Code/);
    await expect(complete(provider(), { state: STATE, code: "x".repeat(1000) })).rejects.toThrow(/Code/);
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["bad_verification_code", /ungültig oder abgelaufen/],
    ["redirect_uri_mismatch", /Rückruf-Adresse/],
    ["incorrect_client_credentials", /Zugangsdaten/],
    ["etwas_neues", /etwas_neues/],
  ])("GitHub-Fehler im 200-Body (%s)", async (error, re) => {
    server.use(http.post("https://github.com/login/oauth/access_token", () => HttpResponse.json({ error, error_description: "Text von GitHub" })));
    await expect(complete(provider())).rejects.toThrow(re);
  });

  it("200 ohne access_token: AuthError", async () => {
    server.use(http.post("https://github.com/login/oauth/access_token", () => HttpResponse.json({})));
    await expect(complete(provider())).rejects.toThrow(/kein Access-Token/);
  });

  it.each([401, 403, 429, 500, 503])("HTTP %i von /user: AuthError mit Status", async (status) => {
    server.use(tokenOk(), http.get("https://api.github.com/user", () => HttpResponse.json({ message: `Fehler ${TOKEN}` }, { status })));
    const e = await complete(provider()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AuthError);
    expect((e as Error).message).toContain(String(status));
    expect((e as Error).message).not.toContain(TOKEN);
  });

  it("HTTP 500 beim Code-Austausch: AuthError", async () => {
    server.use(http.post("https://github.com/login/oauth/access_token", () => new HttpResponse("kaputt", { status: 500 })));
    await expect(complete(provider())).rejects.toThrow(/500/);
  });

  it("HTTP 403 bei /user/orgs: AuthError", async () => {
    server.use(tokenOk(), userOk(), http.get("https://api.github.com/user/orgs", () => HttpResponse.json({}, { status: 403 })));
    await expect(complete(provider({ allowedGroups: ["acme"] }))).rejects.toThrow(/403/);
  });

  it("Netzfehler: AuthError ohne Secrets", async () => {
    server.use(http.post("https://github.com/login/oauth/access_token", () => HttpResponse.error()));
    const e = await complete(provider()).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AuthError);
    expect((e as Error).message).toMatch(/nicht erreichbar/);
    for (const s of [CLIENT_SECRET, CODE]) expect((e as Error).message).not.toContain(s);
  });

  it("kaputtes JSON: AuthError", async () => {
    server.use(http.post("https://github.com/login/oauth/access_token", () => new HttpResponse("<html>", { status: 200 })));
    await expect(complete(provider())).rejects.toThrow(/kein JSON/);
    server.use(tokenOk(), http.get("https://api.github.com/user", () => new HttpResponse("{", { status: 200 })));
    await expect(complete(provider())).rejects.toThrow(/kein JSON/);
  });

  it.each([{}, { id: "5" }, { id: 0 }, { id: 1.5 }])("ungültige Benutzer-ID %j: AuthError", async (over) => {
    server.use(tokenOk(), http.get("https://api.github.com/user", () => HttpResponse.json({ login: "x", ...over })));
    await expect(complete(provider())).rejects.toThrow(/Benutzer-ID/);
  });

  it("Weiterleitungen werden nicht verfolgt", async () => {
    server.use(http.post("https://github.com/login/oauth/access_token", () => new HttpResponse(null, { status: 302, headers: { Location: "https://evil.test/" } })));
    await expect(complete(provider())).rejects.toThrow(/Weiterleitung/);
  });

  it("kein Secret, Code oder Token in Fehlermeldungen oder Logs; Token nur gegen api.github.com", async () => {
    const log: Logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    server.use(tokenOk(), http.get("https://api.github.com/user", () => HttpResponse.error()));
    const e = await complete(provider({}, undefined, log)).catch((x: unknown) => x);
    const text = `${(e as Error).message} ${(e as Error).stack ?? ""} ${JSON.stringify((log.debug as ReturnType<typeof vi.fn>).mock.calls)}`;
    for (const s of [CLIENT_SECRET, CODE, TOKEN, deriveVerifier(CLIENT_SECRET, STATE)]) expect(text).not.toContain(s);
    for (const s of seen) if (s.auth !== null) expect(new URL(s.url).host).toBe("api.github.com");
    expect(seen[0]?.auth).toBeNull();
  });

  it("gibt das Token nicht zurück", async () => {
    server.use(tokenOk(), userOk());
    expect(JSON.stringify(await complete(provider()))).not.toContain(TOKEN);
  });
});
