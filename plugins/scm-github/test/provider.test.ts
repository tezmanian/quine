import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GithubProvider, ScmError, parseRepoUrl, scrub } from "../src/index.js";

const TOKEN = "ghp_geheimes_test_token_123";
const REPO = "https://github.com/acme/widgets";
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Seen {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}
const seen: Seen[] = [];
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
afterEach(() => {
  server.resetHandlers();
  seen.length = 0;
});
afterAll(() => server.close());

async function record(request: Request): Promise<void> {
  const text = await request.clone().text();
  seen.push({ method: request.method, url: request.url, auth: request.headers.get("authorization"), body: text === "" ? undefined : JSON.parse(text) });
}

const provider = (...args: [] | [string | undefined]) => {
  const token = args.length === 0 ? TOKEN : args[0];
  return new GithubProvider({ secrets: async (n) => (n === "GITHUB_TOKEN" ? token : undefined), log: quiet });
};
const prJson = (over: Record<string, unknown> = {}) => ({ number: 7, html_url: "https://github.com/acme/widgets/pull/7", state: "open", merged: false, merged_at: null, ...over });

describe("parseRepoUrl", () => {
  it.each([
    ["https://github.com/acme/widgets", { owner: "acme", repo: "widgets" }],
    ["https://github.com/acme/widgets.git", { owner: "acme", repo: "widgets" }],
    ["https://github.com/acme/widgets/", { owner: "acme", repo: "widgets" }],
    ["https://github.com/a-b/c.d_e", { owner: "a-b", repo: "c.d_e" }],
  ])("akzeptiert %s", (url, expected) => expect(parseRepoUrl(url)).toEqual(expected));

  it.each([
    "http://github.com/acme/widgets",
    "https://gitlab.com/acme/widgets",
    "https://github.com.evil.test/acme/widgets",
    "https://token@github.com/acme/widgets",
    "https://user:pw@github.com/acme/widgets",
    "https://github.com:8443/acme/widgets",
    "https://github.com/acme",
    "https://github.com/acme/widgets/tree/main",
    "https://github.com/acme/widgets?x=1",
    "https://github.com/acme/widgets#frag",
    "https://github.com/acme/..",
    "git@github.com:acme/widgets.git",
    "ssh://git@github.com/acme/widgets",
    "file:///tmp/repo",
    "/tmp/repo",
    "",
  ])("lehnt %j ab", (url) => expect(() => parseRepoUrl(url)).toThrow(ScmError));
});

describe("cloneUrl und gitAuth", () => {
  it("cloneUrl liefert die URL ohne Zugangsdaten", async () => {
    expect(await provider().cloneUrl(REPO)).toBe("https://github.com/acme/widgets.git");
    expect(await provider().cloneUrl(`${REPO}.git/`)).toBe("https://github.com/acme/widgets.git");
    expect(await provider().cloneUrl(REPO)).not.toContain(TOKEN);
  });

  it("gitAuth: genau der Header aus Entscheidung 0011, nur als Umgebung", async () => {
    const { env } = await provider().gitAuth(REPO);
    expect(Object.keys(env).sort()).toEqual(["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"]);
    expect(env["GIT_CONFIG_COUNT"]).toBe("1");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("http.https://github.com/.extraheader");
    expect(env["GIT_CONFIG_VALUE_0"]).toBe(`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
  });

  it("ohne Token oder mit fremder URL: klare Meldung, nichts wird ausgegeben", async () => {
    await expect(provider(undefined).gitAuth(REPO)).rejects.toThrow(/GITHUB_TOKEN ist nicht gesetzt/);
    await expect(provider("").gitAuth(REPO)).rejects.toThrow(/nicht gesetzt/);
    await expect(provider().gitAuth("https://example.test/a/b")).rejects.toThrow(/github\.com/);
  });
});

describe("openPullRequest", () => {
  it("legt den PR an (Branch als head, Basis, Titel, Text) und meldet Nummer, URL und Zustand", async () => {
    server.use(
      http.post("https://api.github.com/repos/acme/widgets/pulls", async ({ request }) => {
        await record(request);
        return HttpResponse.json(prJson(), { status: 201 });
      }),
    );
    const pr = await provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "Titel", body: "Text" });
    expect(pr).toEqual({ number: 7, url: "https://github.com/acme/widgets/pull/7", state: "open" });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.auth).toBe(`token ${TOKEN}`);
    expect(seen[0]?.body).toMatchObject({ head: "quine/t1", base: "main", title: "Titel", body: "Text" });
  });

  it("gibt es für den Branch schon einen offenen PR (422), wird er weiterbenutzt", async () => {
    server.use(
      http.post("https://api.github.com/repos/acme/widgets/pulls", () =>
        HttpResponse.json({ message: "Validation Failed", errors: [{ message: "A pull request already exists for acme:quine/t1." }] }, { status: 422 }),
      ),
      http.get("https://api.github.com/repos/acme/widgets/pulls", async ({ request }) => {
        await record(request);
        return HttpResponse.json([prJson({ number: 3, html_url: "https://github.com/acme/widgets/pull/3" })]);
      }),
    );
    const pr = await provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" });
    expect(pr.number).toBe(3);
    const url = new URL(seen[0]?.url ?? "");
    expect(url.searchParams.get("head")).toBe("acme:quine/t1");
    expect(url.searchParams.get("state")).toBe("open");
  });

  it("Octokit schreibt nichts auf die Konsole (auch nicht die erwartete 422); alles geht ins Logging des Plugins ohne Token", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const lines: { level: string; msg: string; data: unknown }[] = [];
    const log: Logger = {
      debug: (msg, data) => lines.push({ level: "debug", msg, data }),
      info: (msg, data) => lines.push({ level: "info", msg, data }),
      warn: (msg, data) => lines.push({ level: "warn", msg, data }),
      error: (msg, data) => lines.push({ level: "error", msg, data }),
    };
    try {
      server.use(
        http.post("https://api.github.com/repos/acme/widgets/pulls", () => HttpResponse.json({ message: "Validation Failed", errors: [{ message: "A pull request already exists" }] }, { status: 422 })),
        http.get("https://api.github.com/repos/acme/widgets/pulls", () => HttpResponse.json([prJson({ number: 3 })])),
      );
      const p = new GithubProvider({ secrets: async () => TOKEN, log });
      expect((await p.openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" })).number).toBe(3);
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      expect(lines.filter((l) => l.level === "warn" || l.level === "error")).toEqual([]);
      expect(lines.length).toBeGreaterThan(0); // die 422 steht auf Stufe debug im Log des Plugins
      expect(JSON.stringify(lines)).not.toContain(TOKEN);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("422 ohne vorhandenen PR: Fehler mit der Begründung von GitHub", async () => {
    server.use(
      http.post("https://api.github.com/repos/acme/widgets/pulls", () =>
        HttpResponse.json({ message: "Validation Failed", errors: [{ message: "No commits between main and quine/t1" }] }, { status: 422 }),
      ),
      http.get("https://api.github.com/repos/acme/widgets/pulls", () => HttpResponse.json([])),
    );
    await expect(provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" })).rejects.toThrow(/HTTP 422.*Validation Failed.*No commits between/);
  });
});

describe("getPullRequest", () => {
  it.each([
    [{ state: "open" }, "open"],
    [{ state: "closed", merged: false, merged_at: null }, "closed"],
    [{ state: "closed", merged: true, merged_at: "2026-12-06T10:00:00Z" }, "merged"],
    [{ state: "closed", merged_at: "2026-12-06T10:00:00Z" }, "merged"],
  ])("Antwort %j ergibt %s", async (over, state) => {
    server.use(http.get("https://api.github.com/repos/acme/widgets/pulls/7", () => HttpResponse.json(prJson(over))));
    expect((await provider().getPullRequest(REPO, 7)).state).toBe(state);
  });
});

describe("comment", () => {
  it("schreibt den Kommentar unter der Nummer des PR", async () => {
    server.use(
      http.post("https://api.github.com/repos/acme/widgets/issues/7/comments", async ({ request }) => {
        await record(request);
        return HttpResponse.json({ id: 1 }, { status: 201 });
      }),
    );
    await provider().comment(REPO, 7, "Hallo");
    expect(seen[0]?.body).toEqual({ body: "Hallo" });
  });
});

describe("Fehler", () => {
  const cases: [number, RegExp][] = [
    [401, /HTTP 401.*Bad credentials.*ungültig oder abgelaufen/],
    [403, /HTTP 403.*Berechtigung/],
    [404, /HTTP 404.*nicht gefunden/],
    [500, /HTTP 500/],
  ];
  it.each(cases)("Status %i hat eine klare Meldung ohne Token", async (status, pattern) => {
    server.use(http.get("https://api.github.com/repos/acme/widgets/pulls/7", () => HttpResponse.json({ message: status === 401 ? "Bad credentials" : "Antwort", documentation_url: "https://docs.github.com/x" }, { status })));
    const error = await provider().getPullRequest(REPO, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).message).toMatch(pattern);
    expect((error as ScmError).status).toBe(status);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
  });

  it("API nicht erreichbar: Meldung ohne Token", async () => {
    server.use(http.get("https://api.github.com/repos/acme/widgets/pulls/7", () => HttpResponse.error()));
    const error = await provider().getPullRequest(REPO, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).message).toMatch(/nicht erreichbar/);
    expect((error as ScmError).message).not.toContain(TOKEN);
  });

  it("steht das Token in einer Antwort von GitHub, wird es unkenntlich gemacht", async () => {
    server.use(http.get("https://api.github.com/repos/acme/widgets/pulls/7", () => HttpResponse.json({ message: `Token ${TOKEN} abgelehnt` }, { status: 401 })));
    const error = (await provider().getPullRequest(REPO, 7).catch((e: unknown) => e)) as ScmError;
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).toContain("***");
  });

  it("ohne Token wird die API gar nicht erst gerufen", async () => {
    await expect(provider(undefined).getPullRequest(REPO, 7)).rejects.toThrow(/nicht gesetzt/);
    expect(seen).toEqual([]);
  });

  it("scrub entfernt Token und Base64-Form", () => {
    const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(scrub(`a ${TOKEN} b ${b64} c`, TOKEN)).toBe("a *** b *** c");
    expect(scrub("nichts", undefined)).toBe("nichts");
  });
});
