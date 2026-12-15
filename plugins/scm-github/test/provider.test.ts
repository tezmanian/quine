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

  it.each([
    [{ mergeable: false, mergeable_state: "dirty" }, false],
    [{ mergeable: true, mergeable_state: "clean" }, true],
    [{ mergeable: true, mergeable_state: "blocked" }, true],
    [{ mergeable: null }, undefined],
    [{}, undefined],
  ])("mergeable aus %j ergibt %s", async (over, mergeable) => {
    server.use(http.get("https://api.github.com/repos/acme/widgets/pulls/7", () => HttpResponse.json(prJson({ state: "open", ...over }))));
    expect((await provider().getPullRequest(REPO, 7)).mergeable).toBe(mergeable);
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

const API = "https://api.github.com/repos/acme/widgets";
const checkJson = (id: number, over: Record<string, unknown> = {}) => ({ id, name: `job-${id}`, status: "completed", conclusion: "success", html_url: `https://github.com/acme/widgets/actions/runs/1/job/${id}`, ...over });

describe("getChecks", () => {
  it("liefert Kopf-Commit und abgebildete Läufe", async () => {
    server.use(
      http.get(`${API}/pulls/7`, async ({ request }) => {
        await record(request);
        return HttpResponse.json({ ...prJson(), head: { sha: "abc123" } });
      }),
      http.get(`${API}/commits/abc123/check-runs`, async ({ request }) => {
        await record(request);
        return HttpResponse.json({
          total_count: 4,
          check_runs: [
            checkJson(1, { conclusion: "failure" }),
            checkJson(2, { status: "in_progress", conclusion: null }),
            checkJson(3, { status: "queued", conclusion: null, html_url: null, details_url: "https://ci.example/3" }),
            checkJson(4, { conclusion: "startup_failure" }),
          ],
        });
      }),
    );
    const r = await provider().getChecks!(REPO, 7);
    expect(r.headSha).toBe("abc123");
    expect(r.runs).toEqual([
      { id: "1", name: "job-1", status: "completed", conclusion: "failure", url: "https://github.com/acme/widgets/actions/runs/1/job/1" },
      { id: "2", name: "job-2", status: "in_progress", url: "https://github.com/acme/widgets/actions/runs/1/job/2" },
      { id: "3", name: "job-3", status: "queued", url: "https://ci.example/3" },
      { id: "4", name: "job-4", status: "completed", conclusion: "failure", url: "https://github.com/acme/widgets/actions/runs/1/job/4" },
    ]);
    expect(seen.every((s) => (s.auth ?? "").includes(TOKEN))).toBe(true);
  });

  it("liest mehrere Seiten", async () => {
    const pages: string[] = [];
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/commits/abc123/check-runs`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page") ?? "1";
        pages.push(page);
        const start = (Number(page) - 1) * 100;
        const count = page === "1" ? 100 : 30;
        return HttpResponse.json({ total_count: 130, check_runs: Array.from({ length: count }, (_, i) => checkJson(start + i + 1)) });
      }),
    );
    const r = await provider().getChecks!(REPO, 7);
    expect(r.runs).toHaveLength(130);
    expect(pages).toEqual(["1", "2"]);
  });

  it("403 bei den Check-Runs (fein granuliertes Token): Jobs der Workflow-Läufe über die Actions-API", async () => {
    const runsQuery: (string | null)[] = [];
    const jobsQuery: (string | null)[] = [];
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/commits/abc123/check-runs`, () => HttpResponse.json({ message: "Resource not accessible by personal access token" }, { status: 403 })),
      http.get(`${API}/actions/runs`, ({ request }) => {
        runsQuery.push(new URL(request.url).searchParams.get("head_sha"));
        return HttpResponse.json({ total_count: 2, workflow_runs: [{ id: 10 }, { id: 11 }] });
      }),
      http.get(`${API}/actions/runs/:runId/jobs`, ({ request, params }) => {
        jobsQuery.push(new URL(request.url).searchParams.get("filter"));
        const jobs = params.runId === "10" ? [checkJson(101, { conclusion: "failure" }), checkJson(102, { status: "waiting", conclusion: null })] : [checkJson(111)];
        return HttpResponse.json({ total_count: jobs.length, jobs });
      }),
    );
    const r = await provider().getChecks!(REPO, 7);
    expect(r.headSha).toBe("abc123");
    expect(r.runs).toEqual([
      { id: "101", name: "job-101", status: "completed", conclusion: "failure", url: "https://github.com/acme/widgets/actions/runs/1/job/101" },
      { id: "102", name: "job-102", status: "queued", url: "https://github.com/acme/widgets/actions/runs/1/job/102" },
      { id: "111", name: "job-111", status: "completed", conclusion: "success", url: "https://github.com/acme/widgets/actions/runs/1/job/111" },
    ]);
    expect(runsQuery).toEqual(["abc123"]);
    expect(jobsQuery).toEqual(["latest", "latest"]);
  });

  it("andere Fehler bei den Check-Runs: kein Weg über die Actions-API", async () => {
    let actionsCalled = false;
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/commits/abc123/check-runs`, () => HttpResponse.json({ message: "Server Error" }, { status: 500 })),
      http.get(`${API}/actions/runs`, () => {
        actionsCalled = true;
        return HttpResponse.json({ total_count: 0, workflow_runs: [] });
      }),
    );
    const error = await provider().getChecks!(REPO, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect(actionsCalled).toBe(false);
  });

  it("403 auch bei der Actions-API: klare Meldung mit dem nötigen Recht, ohne Token", async () => {
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/commits/abc123/check-runs`, () => HttpResponse.json({ message: "Forbidden" }, { status: 403 })),
      http.get(`${API}/actions/runs`, () => HttpResponse.json({ message: "Forbidden" }, { status: 403 })),
    );
    const error = await provider().getChecks!(REPO, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).status).toBe(403);
    expect(String((error as ScmError).message)).toContain("Actions „Read and write“");
    expect(String((error as ScmError).message)).not.toContain(TOKEN);
  });

  it("Fehler: klare Meldung ohne Token", async () => {
    server.use(http.get(`${API}/pulls/7`, () => HttpResponse.json({ message: "Not Found" }, { status: 404 })));
    const error = await provider().getChecks!(REPO, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect(String((error as ScmError).message)).not.toContain(TOKEN);
  });
});

describe("getCheckLog", () => {
  const LOG_URL = `${API}/actions/jobs/55/logs`;
  const BLOB = "https://pipelines.actions.githubusercontent.com/abc/log.txt?sig=1";
  const blobSeen: { auth: string | null; range: string | null }[] = [];
  const redirectTo = (location: string) => http.get(LOG_URL, async ({ request }) => {
    await record(request);
    return new HttpResponse(null, { status: 302, headers: { location } });
  });

  it("folgt der Weiterleitung ohne Authorization-Header, bittet um das Ende, entfernt ANSI und Token", async () => {
    blobSeen.length = 0;
    const body = `halbe Zeile\n\u001b[31mFAIL\u001b[0m test/a.test.ts ${TOKEN}\nletzte Zeile\n`;
    server.use(
      redirectTo(BLOB),
      http.get("https://pipelines.actions.githubusercontent.com/abc/log.txt", ({ request }) => {
        blobSeen.push({ auth: request.headers.get("authorization"), range: request.headers.get("range") });
        return new HttpResponse(body, { status: 206 });
      }),
    );
    const log = await provider().getCheckLog!(REPO, "55", { maxBytes: 5000 });
    expect(seen[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(blobSeen).toEqual([{ auth: null, range: "bytes=-5000" }]);
    expect(log).toBe("FAIL test/a.test.ts ***\nletzte Zeile\n"); // halbe erste Zeile (206) entfällt
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain("\u001b");
  });

  it("kürzt auf das Ende, wenn der Host kein Range kennt (200)", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => `zeile ${String(i).padStart(3, "0")}`).join("\n");
    server.use(redirectTo(BLOB), http.get("https://pipelines.actions.githubusercontent.com/abc/log.txt", () => new HttpResponse(lines, { status: 200 })));
    const log = await provider().getCheckLog!(REPO, "55", { maxBytes: 100 });
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(100);
    expect(log.endsWith("zeile 199")).toBe(true);
    expect(log.startsWith("zeile ")).toBe(true);
    expect(log).not.toContain("zeile 000");
  });

  it("lehnt nicht erlaubte Hosts und nicht-https ab; es geht keine Anfrage dorthin", async () => {
    let hits = 0;
    server.use(
      http.get("https://evil.test/log", () => (hits++, new HttpResponse("x"))),
      http.get("http://pipelines.actions.githubusercontent.com/log", () => (hits++, new HttpResponse("x"))),
      http.get("https://actions.githubusercontent.com.evil.test/log", () => (hits++, new HttpResponse("x"))),
    );
    for (const target of ["https://evil.test/log", "http://pipelines.actions.githubusercontent.com/log", "https://actions.githubusercontent.com.evil.test/log", "not a url"]) {
      server.use(redirectTo(target));
      const error = await provider().getCheckLog!(REPO, "55", { maxBytes: 1000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ScmError);
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
    }
    expect(hits).toBe(0);
  });

  it("Fehler der Antworten: 403 nennt das Recht, 404 ist klar, kein Token in der Meldung", async () => {
    server.use(http.get(LOG_URL, () => HttpResponse.json({ message: `x ${TOKEN}` }, { status: 403 })));
    const e403 = (await provider().getCheckLog!(REPO, "55", { maxBytes: 100 }).catch((e: unknown) => e)) as ScmError;
    expect(e403.message).toMatch(/Actions/);
    expect(e403.status).toBe(403);
    server.use(http.get(LOG_URL, () => new HttpResponse(null, { status: 404 })));
    expect(((await provider().getCheckLog!(REPO, "55", { maxBytes: 100 }).catch((e: unknown) => e)) as ScmError).message).toMatch(/nicht gefunden/);
    expect(String(await provider().getCheckLog!(REPO, "../x", { maxBytes: 100 }).catch((e: unknown) => e))).toMatch(/ungültige ID/);
  });
});

describe("rerunFailedChecks", () => {
  it("startet fehlgeschlagene Workflow-Läufe zum Kopf-Commit neu, nur diese", async () => {
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/actions/runs`, async ({ request }) => {
        await record(request);
        return HttpResponse.json({
          total_count: 3,
          workflow_runs: [
            { id: 10, status: "completed", conclusion: "failure" },
            { id: 11, status: "completed", conclusion: "success" },
            { id: 12, status: "completed", conclusion: "timed_out" },
          ],
        });
      }),
      http.post(`${API}/actions/runs/:id/rerun-failed-jobs`, async ({ request, params }) => {
        seen.push({ method: "POST", url: String(params["id"]), auth: request.headers.get("authorization"), body: undefined });
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    await provider().rerunFailedChecks!(REPO, 7);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("head_sha")).toBe("abc123");
    expect(seen.filter((s) => s.method === "POST").map((s) => s.url)).toEqual(["10", "12"]);
  });

  it("ohne fehlgeschlagenen Lauf passiert nichts", async () => {
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/actions/runs`, () => HttpResponse.json({ total_count: 0, workflow_runs: [] })),
    );
    await expect(provider().rerunFailedChecks!(REPO, 7)).resolves.toBeUndefined();
  });

  it("403 ohne Actions-Recht: klare Meldung", async () => {
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: "abc123" } })),
      http.get(`${API}/actions/runs`, () => HttpResponse.json({ total_count: 1, workflow_runs: [{ id: 10, status: "completed", conclusion: "failure" }] })),
      http.post(`${API}/actions/runs/10/rerun-failed-jobs`, () => HttpResponse.json({ message: "Resource not accessible by personal access token" }, { status: 403 })),
    );
    const error = (await provider().rerunFailedChecks!(REPO, 7).catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.status).toBe(403);
    expect(error.message).toMatch(/Actions „Read and write“/);
    expect(error.message).not.toContain(TOKEN);
  });
});

describe("rerunCommitChecks", () => {
  it("startet nur fehlgeschlagene Läufe des angegebenen Commits neu, ohne den Pull Request zu lesen", async () => {
    server.use(
      http.get(`${API}/actions/runs`, async ({ request }) => {
        await record(request);
        return HttpResponse.json({ total_count: 2, workflow_runs: [{ id: 20, status: "completed", conclusion: "failure" }, { id: 21, status: "completed", conclusion: "success" }] });
      }),
      http.post(`${API}/actions/runs/:id/rerun-failed-jobs`, async ({ request, params }) => {
        seen.push({ method: "POST", url: String(params["id"]), auth: request.headers.get("authorization"), body: undefined });
        return HttpResponse.json({}, { status: 201 });
      }),
    );
    await expect(provider().rerunCommitChecks!(REPO, "def456")).resolves.toBe(1);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("head_sha")).toBe("def456");
    expect(seen.filter((x) => x.method === "POST").map((x) => x.url)).toEqual(["20"]);
  });

  it("ohne fehlgeschlagenen Lauf zum Commit: Rückgabe 0, nichts neu gestartet", async () => {
    server.use(http.get(`${API}/actions/runs`, () => HttpResponse.json({ total_count: 1, workflow_runs: [{ id: 21, status: "completed", conclusion: "success" }] })));
    await expect(provider().rerunCommitChecks!(REPO, "def456")).resolves.toBe(0);
  });

  it("403 ohne Actions-Recht: klare Meldung", async () => {
    server.use(
      http.get(`${API}/actions/runs`, () => HttpResponse.json({ total_count: 1, workflow_runs: [{ id: 10, status: "completed", conclusion: "failure" }] })),
      http.post(`${API}/actions/runs/10/rerun-failed-jobs`, () => HttpResponse.json({ message: "no" }, { status: 403 })),
    );
    const error = (await provider().rerunCommitChecks!(REPO, "def456").catch((e: unknown) => e)) as ScmError;
    expect(error.status).toBe(403);
    expect(error.message).toMatch(/Actions „Read and write“/);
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

describe("listReviewFeedback", () => {
  const review = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    user: { login: "alice" },
    body: `Review ${id}`,
    state: "CHANGES_REQUESTED",
    author_association: "MEMBER",
    submitted_at: "2026-12-07T10:00:00Z",
    ...over,
  });
  const comment = (id: number, reviewId: number | null, over: Record<string, unknown> = {}) => ({
    id,
    pull_request_review_id: reviewId,
    user: { login: "alice" },
    body: `Kommentar ${id}`,
    author_association: "OWNER",
    path: "src/a.ts",
    line: 12,
    original_line: 10,
    created_at: "2026-12-07T09:59:00Z",
    ...over,
  });
  const talk = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    user: { login: "bob" },
    body: `/quine Auftrag ${id}`,
    author_association: "MEMBER",
    created_at: "2026-12-07T11:00:00Z",
    ...over,
  });
  const serve = (
    reviews: unknown[] | ((page: number) => unknown[]),
    comments: unknown[] | ((page: number) => unknown[]) = [],
    conversation: unknown[] | ((page: number) => unknown[]) = [],
  ) =>
    server.use(
      http.get(`${API}/issues/7/comments`, async ({ request }) => {
        await record(request);
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        return HttpResponse.json(typeof conversation === "function" ? conversation(page) : conversation);
      }),
      http.get(`${API}/pulls/7/reviews`, async ({ request }) => {
        await record(request);
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        return HttpResponse.json(typeof reviews === "function" ? reviews(page) : reviews);
      }),
      http.get(`${API}/pulls/7/comments`, async ({ request }) => {
        await record(request);
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        return HttpResponse.json(typeof comments === "function" ? comments(page) : comments);
      }),
    );

  it("lässt nur OWNER, MEMBER und COLLABORATOR durch (Reviews und Kommentare)", async () => {
    const assoc = ["OWNER", "MEMBER", "COLLABORATOR", "NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", undefined];
    serve(
      assoc.map((a, i) => review(100 + i, { author_association: a })),
      assoc.map((a, i) => comment(500 + i, 100 + i, { author_association: a })),
    );
    // Alle Reviews gehören zu einem berechtigten Autor nur, wenn auch ihre Zuordnung stimmt: Kommentare der anderen entfallen.
    const result = await provider().listReviewFeedback!(REPO, 7);
    expect(result.filter((r) => r.kind === "review").map((r) => r.id)).toEqual(["100", "101", "102"]);
    expect(result.filter((r) => r.kind === "comment").map((r) => r.id)).toEqual(["100:500", "101:501", "102:502"]);
  });

  it("bildet Status ab; PENDING und DISMISSED entfallen", async () => {
    serve(["CHANGES_REQUESTED", "APPROVED", "COMMENTED", "PENDING", "DISMISSED"].map((state, i) => review(i + 1, { state })));
    const result = await provider().listReviewFeedback!(REPO, 7);
    expect(result.map((r) => [r.id, r.state])).toEqual([
      ["1", "changes_requested"],
      ["2", "approved"],
      ["3", "commented"],
    ]);
    expect(result[0]).toMatchObject({ author: "alice", kind: "review", body: "Review 1", createdAt: "2026-12-07T10:00:00Z" });
  });

  it("Zeilen-Kommentar: id <reviewId>:<commentId>, Datei und Zeile (auch original_line); ohne Review-ID entfällt er", async () => {
    serve(
      [review(9)],
      [comment(1, 9), comment(2, 9, { line: null }), comment(3, null), comment(4, 77), comment(5, 9, { user: null })],
    );
    const result = await provider().listReviewFeedback!(REPO, 7);
    expect(result.filter((r) => r.kind === "comment")).toEqual([
      { id: "9:1", author: "alice", kind: "comment", body: "Kommentar 1", path: "src/a.ts", line: 12, createdAt: "2026-12-07T09:59:00Z" },
      { id: "9:2", author: "alice", kind: "comment", body: "Kommentar 2", path: "src/a.ts", line: 10, createdAt: "2026-12-07T09:59:00Z" },
    ]);
  });

  it("since filtert Reviews, nicht deren Kommentare", async () => {
    serve(
      [review(1, { submitted_at: "2026-12-06T10:00:00Z" }), review(2, { submitted_at: "2026-12-07T10:00:00Z" })],
      [comment(10, 1), comment(20, 2, { created_at: "2026-12-01T00:00:00Z" })],
    );
    const result = await provider().listReviewFeedback!(REPO, 7, { since: "2026-12-07T00:00:00Z" });
    expect(result.map((r) => r.id)).toEqual(["2", "2:20"]);
  });

  it("paginiert Reviews und Kommentare", async () => {
    const many = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i + 1));
    serve(
      (page) => (page === 1 ? many(100, (i) => review(i)) : page === 2 ? [review(101)] : []),
      (page) => (page === 1 ? many(100, (i) => comment(i, 1)) : page === 2 ? [comment(101, 101)] : []),
    );
    const result = await provider().listReviewFeedback!(REPO, 7);
    expect(result.filter((r) => r.kind === "review")).toHaveLength(101);
    expect(result.filter((r) => r.kind === "comment")).toHaveLength(101);
  });

  it("Unterhaltungs-Kommentare: kind comment, ohne Datei, id issue:<id>, nur OWNER/MEMBER/COLLABORATOR, auch ohne Reviews", async () => {
    const assoc = ["OWNER", "MEMBER", "COLLABORATOR", "NONE", "CONTRIBUTOR", undefined];
    serve([], [], [...assoc.map((a, i) => talk(30 + i, { author_association: a })), talk(40, { user: null })]);
    const result = await provider().listReviewFeedback!(REPO, 7);
    expect(result.map((r) => r.id)).toEqual(["issue:30", "issue:31", "issue:32"]);
    expect(result[0]).toEqual({ id: "issue:30", author: "bob", kind: "comment", body: "/quine Auftrag 30", createdAt: "2026-12-07T11:00:00Z" });
    expect(result[0]).not.toHaveProperty("path");
  });

  it("Unterhaltungs-Kommentare: since filtert nach Erstellzeit (Bearbeitung zählt nicht)", async () => {
    serve(
      [],
      [],
      [talk(1, { created_at: "2026-12-06T10:00:00Z", updated_at: "2026-12-08T10:00:00Z" }), talk(2, { created_at: "2026-12-07T10:00:00Z" })],
    );
    const result = await provider().listReviewFeedback!(REPO, 7, { since: "2026-12-07T00:00:00Z" });
    expect(result.map((r) => r.id)).toEqual(["issue:2"]);
  });

  it("Unterhaltungs-Kommentare werden paginiert", async () => {
    serve([], [], (page) => (page === 1 ? Array.from({ length: 100 }, (_, i) => talk(i + 1)) : page === 2 ? [talk(101)] : []));
    const result = await provider().listReviewFeedback!(REPO, 7);
    expect(result).toHaveLength(101);
    expect(result.at(-1)?.id).toBe("issue:101");
  });

  it("403: klare Meldung mit dem Recht, ohne Token", async () => {
    server.use(http.get(`${API}/pulls/7/reviews`, () => HttpResponse.json({ message: `Forbidden ${TOKEN}` }, { status: 403 })));
    const error = (await provider().listReviewFeedback!(REPO, 7).catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.status).toBe(403);
    expect(error.message).toMatch(/Pull requests/);
    expect(error.message).not.toContain(TOKEN);
  });

  it("das Token geht als Authorization nur an api.github.com", async () => {
    serve([review(1)], [comment(1, 1)]);
    await provider().listReviewFeedback!(REPO, 7);
    expect(seen.length).toBe(3);
    for (const s of seen) {
      expect(new URL(s.url).host).toBe("api.github.com");
      expect(s.auth).toMatch(new RegExp(TOKEN));
    }
  });
});

// ---- Auto-Merge (Entscheidung 0030) ---------------------------------------------------

const SHA = "a".repeat(40);
const MERGE_SHA = "b".repeat(40);

describe("mergePullRequest", () => {
  it("mergt per Squash mit dem erwarteten Kopf als sha und liefert den Merge-Commit", async () => {
    server.use(
      http.put(`${API}/pulls/7/merge`, async ({ request }) => {
        await record(request);
        return HttpResponse.json({ merged: true, sha: MERGE_SHA, message: "Pull Request successfully merged" });
      }),
    );
    const r = await provider().mergePullRequest!(REPO, 7, { method: "squash", expectedHeadSha: SHA, title: "plugin: Merge" });
    expect(r).toEqual({ sha: MERGE_SHA });
    expect(seen[0]?.body).toEqual({ merge_method: "squash", sha: SHA, commit_title: "plugin: Merge" });
    expect(seen[0]?.auth).toContain(TOKEN);
  });

  it.each([
    [403, "Berechtigung"],
    [405, "nicht mergebar"],
    [409, "Kopf des Pull Requests hat sich geändert"],
    [422, "abgelehnt"],
  ])("HTTP %i: verständliche Meldung mit Status, ohne Token", async (status, text) => {
    server.use(http.put(`${API}/pulls/7/merge`, () => HttpResponse.json({ message: `Fehler ${TOKEN}` }, { status })));
    const error = await provider().mergePullRequest!(REPO, 7, { method: "squash", expectedHeadSha: SHA }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).status).toBe(status);
    expect((error as ScmError).message).toContain(text);
    expect((error as ScmError).message).not.toContain(TOKEN);
  });

  it("merged: false gilt als Fehler", async () => {
    server.use(http.put(`${API}/pulls/7/merge`, () => HttpResponse.json({ merged: false, message: "nein" })));
    await expect(provider().mergePullRequest!(REPO, 7, { method: "squash", expectedHeadSha: SHA })).rejects.toBeInstanceOf(ScmError);
  });
});

describe("listPullRequestFiles", () => {
  const file = (i: number, over: Record<string, unknown> = {}) => ({ filename: `src/f${i}.ts`, status: "modified", ...over });

  it("liest mehrere Seiten und nennt bei Umbenennung auch den alten Pfad", async () => {
    const pages: string[] = [];
    server.use(
      http.get(`${API}/pulls/7/files`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page") ?? "1";
        pages.push(page);
        if (page === "1") return HttpResponse.json(Array.from({ length: 100 }, (_, i) => file(i)));
        return HttpResponse.json([file(100, { status: "renamed", previous_filename: "old/name.ts" })]);
      }),
    );
    const files = await provider().listPullRequestFiles!(REPO, 7);
    expect(pages).toEqual(["1", "2"]);
    expect(files).toHaveLength(102);
    expect(files).toContain("old/name.ts");
  });

  it("schneidet bei 3000 Pfaden ab", async () => {
    server.use(http.get(`${API}/pulls/7/files`, ({ request }) => {
      const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
      return HttpResponse.json(Array.from({ length: 100 }, (_, i) => file(page * 100 + i)));
    }));
    expect(await provider().listPullRequestFiles!(REPO, 7)).toHaveLength(3000);
  });
});

describe("getPullRequestDiff", () => {
  const pr = () => http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: SHA }, base: { ref: "main" } }));
  const f = (name: string, over: Record<string, unknown> = {}) => ({ filename: name, status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-a\n+b", ...over });

  it("liest mehrere Seiten, Umbenennung und Kopf", async () => {
    server.use(
      pr(),
      http.get(`${API}/pulls/7/files`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page") ?? "1";
        if (page === "1") return HttpResponse.json(Array.from({ length: 100 }, (_, i) => f(`src/f${i}.ts`)));
        return HttpResponse.json([f("new.ts", { status: "renamed", previous_filename: "old.ts" })]);
      }),
    );
    const diff = await provider().getPullRequestDiff(REPO, 7);
    expect(diff.headSha).toBe(SHA);
    expect(diff.files).toHaveLength(101);
    expect(diff.files[100]).toMatchObject({ path: "new.ts", previousPath: "old.ts", status: "renamed" });
    expect(diff.truncated).toBe(false);
  });

  it("markiert fehlenden Patch als gekürzt bzw. binär", async () => {
    server.use(
      pr(),
      http.get(`${API}/pulls/7/files`, () => HttpResponse.json([f("big.ts", { patch: undefined, additions: 5000 }), f("logo.png", { patch: undefined, additions: 0, deletions: 0 })])),
    );
    const diff = await provider().getPullRequestDiff(REPO, 7);
    expect(diff.files[0]).toMatchObject({ path: "big.ts", truncated: true });
    expect(diff.files[0]?.patch).toBeUndefined();
    expect(diff.files[1]).toMatchObject({ path: "logo.png", binary: true });
    expect(diff.truncated).toBe(true);
  });

  it("kürzt je Datei, insgesamt und nach Dateizahl", async () => {
    const long = `@@ -1 +1 @@\n${"+x\n".repeat(100)}`;
    server.use(pr(), http.get(`${API}/pulls/7/files`, () => HttpResponse.json([f("a.ts", { patch: long }), f("b.ts", { patch: long }), f("c.ts")])));
    const diff = await provider().getPullRequestDiff(REPO, 7, { maxFiles: 2, maxFileBytes: 50, maxTotalBytes: 80 });
    expect(diff.files).toHaveLength(2);
    expect(diff.omittedFiles).toBe(1);
    expect(diff.truncated).toBe(true);
    expect(diff.files[0]?.truncated).toBe(true);
    expect(Buffer.byteLength(diff.files[0]?.patch ?? "")).toBeLessThanOrEqual(50);
    const total = diff.files.reduce((n, x) => n + Buffer.byteLength(x.patch ?? ""), 0);
    expect(total).toBeLessThanOrEqual(80);
  });
});

describe("getCommitChecks", () => {
  it("liefert die Läufe eines Commits", async () => {
    server.use(http.get(`${API}/commits/${MERGE_SHA}/check-runs`, () => HttpResponse.json({ total_count: 1, check_runs: [checkJson(1, { conclusion: "success" })] })));
    const runs = await provider().getCommitChecks!(REPO, MERGE_SHA);
    expect(runs).toEqual([{ id: "1", name: "job-1", status: "completed", conclusion: "success", url: "https://github.com/acme/widgets/actions/runs/1/job/1" }]);
  });

  it("403 bei den Check-Runs: Rückfall auf die Actions-API", async () => {
    server.use(
      http.get(`${API}/commits/${MERGE_SHA}/check-runs`, () => HttpResponse.json({ message: "Resource not accessible" }, { status: 403 })),
      http.get(`${API}/actions/runs`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("head_sha")).toBe(MERGE_SHA);
        return HttpResponse.json({ total_count: 1, workflow_runs: [{ id: 10 }] });
      }),
      http.get(`${API}/actions/runs/10/jobs`, () => HttpResponse.json({ total_count: 1, jobs: [checkJson(101, { conclusion: "failure" })] })),
    );
    const runs = await provider().getCommitChecks!(REPO, MERGE_SHA);
    expect(runs.map((r) => [r.id, r.conclusion])).toEqual([["101", "failure"]]);
  });

  it("lehnt eine ungültige Commit-ID ab", async () => {
    await expect(provider().getCommitChecks!(REPO, "../x")).rejects.toBeInstanceOf(ScmError);
  });
});

describe("getCheckAnnotations", () => {
  const ann = (level: string, over: Record<string, unknown> = {}) => ({ annotation_level: level, title: "e2e/smoke.spec.ts:234 › Worker: Panel", message: "boom", path: "e2e/smoke.spec.ts", ...over });

  it("liefert nur Fehler-Annotations", async () => {
    server.use(http.get(`${API}/check-runs/5/annotations`, () => HttpResponse.json([ann("failure"), ann("warning"), ann("notice"), ann("error", { title: null, path: "" })])));
    const list = await provider().getCheckAnnotations!(REPO, "5");
    expect(list).toEqual([
      { title: "e2e/smoke.spec.ts:234 › Worker: Panel", message: "boom", path: "e2e/smoke.spec.ts", level: "failure" },
      { message: "boom", level: "error" },
    ]);
  });

  it("liest mehrere Seiten", async () => {
    const pages: string[] = [];
    server.use(
      http.get(`${API}/check-runs/5/annotations`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page") ?? "";
        pages.push(page);
        return HttpResponse.json(page === "1" ? Array.from({ length: 100 }, () => ann("failure")) : [ann("failure")]);
      }),
    );
    expect(await provider().getCheckAnnotations!(REPO, "5")).toHaveLength(101);
    expect(pages).toEqual(["1", "2"]);
  });

  it.each([403, 404])("Status %i wirft einen ScmError", async (status) => {
    server.use(http.get(`${API}/check-runs/5/annotations`, () => HttpResponse.json({ message: "nein" }, { status })));
    const error = (await provider().getCheckAnnotations!(REPO, "5").catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.status).toBe(status);
  });

  it("bereinigt Token-Muster (Beispiel erst zur Laufzeit zusammengesetzt)", async () => {
    const fake = ["gh", "p_", "A".repeat(24)].join("");
    server.use(http.get(`${API}/check-runs/5/annotations`, () => HttpResponse.json([ann("failure", { title: `t ${fake}`, message: `m ${fake} ${TOKEN}` })])));
    const text = JSON.stringify(await provider().getCheckAnnotations!(REPO, "5"));
    expect(text).not.toContain(fake);
    expect(text).not.toContain(TOKEN);
  });

  it("lehnt eine ungültige ID ab", async () => {
    await expect(provider().getCheckAnnotations!(REPO, "../x")).rejects.toBeInstanceOf(ScmError);
  });
});

describe("getBranchHead", () => {
  it("ohne Branch: Standard-Branch aus dem Repo, dann dessen Kopf", async () => {
    server.use(
      http.get(API, () => HttpResponse.json({ default_branch: "trunk" })),
      http.get(`${API}/branches/trunk`, () => HttpResponse.json({ name: "trunk", commit: { sha: MERGE_SHA } })),
    );
    expect(await provider().getBranchHead!(REPO)).toEqual({ sha: MERGE_SHA });
  });

  it("mit Branch: nur der Kopf dieses Branches", async () => {
    server.use(http.get(`${API}/branches/release`, () => HttpResponse.json({ name: "release", commit: { sha: SHA } })));
    expect(await provider().getBranchHead!(REPO, "release")).toEqual({ sha: SHA });
  });

  it("unbekannter Branch (404), ungültiger Name und Fehler der API werfen", async () => {
    server.use(
      http.get(`${API}/branches/weg`, () => HttpResponse.json({ message: "Branch not found" }, { status: 404 })),
      http.get(API, () => HttpResponse.json({ message: "Server Error" }, { status: 500 })),
    );
    await expect(provider().getBranchHead!(REPO, "weg")).rejects.toThrow();
    await expect(provider().getBranchHead!(REPO, "a\nb")).rejects.toBeInstanceOf(ScmError);
    await expect(provider().getBranchHead!(REPO)).rejects.toThrow();
  });
});

describe("commitsBehindBase", () => {
  it("vergleicht Basis-Branch und Kopf", async () => {
    server.use(
      http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: SHA }, base: { ref: "main" } })),
      http.get(`${API}/compare/main...${SHA}`, () => HttpResponse.json({ behind_by: 3, ahead_by: 1 })),
    );
    expect(await provider().commitsBehindBase(REPO, 7)).toEqual({ headSha: SHA, behindBy: 3 });
  });
});

describe("staleness", () => {
  const file = (name: string, extra: Record<string, unknown> = {}) => ({ filename: name, status: "modified", ...extra });
  const pr = () => http.get(`${API}/pulls/7`, () => HttpResponse.json({ ...prJson(), head: { sha: SHA }, base: { ref: "main" } }));

  it("Dateien beider Seiten, Umbenennung mit altem Pfad", async () => {
    server.use(
      pr(),
      http.get(`${API}/compare/main...${SHA}`, () => HttpResponse.json({ behind_by: 2, ahead_by: 1, files: [file("src/a.ts"), file("src/n.ts", { status: "renamed", previous_filename: "src/o.ts" })] })),
      http.get(`${API}/compare/${SHA}...main`, () => HttpResponse.json({ behind_by: 0, ahead_by: 2, files: [file("src/o.ts")] })),
    );
    expect(await provider().staleness(REPO, 7)).toEqual({ headSha: SHA, behindBy: 2, prFiles: ["src/a.ts", "src/n.ts", "src/o.ts"], mainFiles: ["src/o.ts"] });
  });

  it("main nicht weiter: keine zweite Abfrage", async () => {
    server.use(pr(), http.get(`${API}/compare/main...${SHA}`, () => HttpResponse.json({ behind_by: 0, ahead_by: 1, files: [file("a.ts")] })));
    expect(await provider().staleness(REPO, 7)).toEqual({ headSha: SHA, behindBy: 0, prFiles: ["a.ts"], mainFiles: [] });
  });

  it("300 Dateien: abgeschnitten", async () => {
    const page = (n: number) => Array.from({ length: 100 }, (_, i) => file(`f${n}-${i}.ts`));
    server.use(
      pr(),
      http.get(`${API}/compare/main...${SHA}`, ({ request }) => HttpResponse.json({ behind_by: 1, ahead_by: 1, files: page(Number(new URL(request.url).searchParams.get("page"))) })),
      http.get(`${API}/compare/${SHA}...main`, () => HttpResponse.json({ behind_by: 0, ahead_by: 1, files: [file("x.ts")] })),
    );
    const res = await provider().staleness(REPO, 7);
    expect(res.truncated).toBe(true);
    expect(res.prFiles).toHaveLength(300);
  });
});

describe("deleteBranch (Entscheidung 0031)", () => {
  it("löscht den Ref des Branches", async () => {
    server.use(http.delete(`${API}/git/refs/heads/quine-wip/abc-1`, async ({ request }) => { await record(request); return new HttpResponse(null, { status: 204 }); }));
    await provider().deleteBranch!(REPO, "quine-wip/abc-1");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("DELETE");
    expect(seen[0]?.auth).toContain(TOKEN);
  });

  it.each([404, 422])("HTTP %i gilt als Erfolg (Branch ist schon weg)", async (status) => {
    server.use(http.delete(`${API}/git/refs/heads/quine-wip/abc-1`, () => HttpResponse.json({ message: "Reference does not exist" }, { status })));
    await expect(provider().deleteBranch!(REPO, "quine-wip/abc-1")).resolves.toBeUndefined();
  });

  it.each(["main", "quine/abc", "quine-wip/../x", "quine-wip/", "quine-wip/a/b", "refs/heads/quine-wip/a", "quine-wip/-a", `quine-wip/${"a".repeat(101)}`])("lehnt %s ab, ohne Aufruf an GitHub", async (branch) => {
    await expect(provider().deleteBranch!(REPO, branch)).rejects.toBeInstanceOf(ScmError);
    expect(seen).toEqual([]);
  });

  it("sonstige Fehler (403, 500) enthalten das Token nicht", async () => {
    for (const status of [403, 500]) {
      server.use(http.delete(`${API}/git/refs/heads/quine-wip/abc-1`, () => HttpResponse.json({ message: `Protected ${TOKEN}` }, { status })));
      const error = (await provider().deleteBranch!(REPO, "quine-wip/abc-1").catch((e: unknown) => e)) as ScmError;
      expect(error).toBeInstanceOf(ScmError);
      expect(error.status).toBe(status);
      expect(error.message).not.toContain(TOKEN);
    }
  });
});

describe("listBranches (Entscheidung 0031)", () => {
  const ref = (i: number) => ({ ref: `refs/heads/quine-wip/t${i}`, object: { sha: `sha${i}` } });
  const commit = (date?: string) => HttpResponse.json({ sha: "x", committer: date ? { date } : null });

  it("liefert Namen mit Datum des letzten Commits; fehlt das Datum, bleibt es leer", async () => {
    server.use(
      http.get(`${API}/git/matching-refs/heads/quine-wip/`, () => HttpResponse.json([ref(1), ref(2), ref(3)])),
      http.get(`${API}/git/commits/sha1`, () => commit("2026-12-01T10:00:00Z")),
      http.get(`${API}/git/commits/sha2`, () => commit()),
      http.get(`${API}/git/commits/sha3`, () => HttpResponse.json({ message: "weg" }, { status: 404 })),
    );
    expect(await provider().listBranches!(REPO, "quine-wip/")).toEqual([{ name: "quine-wip/t1", committedAt: "2026-12-01T10:00:00Z" }, { name: "quine-wip/t2" }, { name: "quine-wip/t3" }]);
  });

  it("paginiert über mehrere Seiten", async () => {
    const pages: string[] = [];
    server.use(
      http.get(`${API}/git/matching-refs/heads/quine-wip/`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        pages.push(String(page));
        return HttpResponse.json(page === 1 ? Array.from({ length: 100 }, (_, i) => ref(i)) : [ref(100)]);
      }),
      http.get(`${API}/git/commits/:sha`, () => commit("2026-12-01T10:00:00Z")),
    );
    const out = await provider().listBranches!(REPO, "quine-wip/");
    expect(pages).toEqual(["1", "2"]);
    expect(out).toHaveLength(101);
  });

  it("liefert höchstens 1000 Branches", async () => {
    server.use(
      http.get(`${API}/git/matching-refs/heads/quine-wip/`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        return HttpResponse.json(Array.from({ length: 100 }, (_, i) => ref(page * 100 + i)));
      }),
      http.get(`${API}/git/commits/:sha`, () => commit("2026-12-01T10:00:00Z")),
    );
    expect(await provider().listBranches!(REPO, "quine-wip/")).toHaveLength(1000);
  });

  it("anderes Präfix wird abgelehnt, ohne Aufruf", async () => {
    await expect(provider().listBranches!(REPO, "quine/")).rejects.toBeInstanceOf(ScmError);
    expect(seen).toEqual([]);
  });

  it("Fehler beim Auflisten: Meldung ohne Token", async () => {
    server.use(http.get(`${API}/git/matching-refs/heads/quine-wip/`, () => HttpResponse.json({ message: TOKEN }, { status: 403 })));
    const error = (await provider().listBranches!(REPO, "quine-wip/").catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.message).not.toContain(TOKEN);
  });
});

describe("compareToBase", () => {
  const DEPLOYED = "a1b2c3d4e5f6";
  const MAIN_SHA = "f".repeat(40);
  const commit = (n: number, message: string) => ({ sha: `c${n}`.padEnd(40, "0"), commit: { message } });
  const branch = () => http.get(`${API}/branches/main`, () => HttpResponse.json({ commit: { sha: MAIN_SHA } }));
  const pull = (n: number, body: string | null = "Text") =>
    http.get(`${API}/pulls/${n}`, () => HttpResponse.json({ ...prJson({ number: n }), title: `PR ${n}`, html_url: `https://github.com/acme/widgets/pull/${n}`, body }));

  it("liest PR-Nummern aus Squash- und Merge-Nachrichten und holt die PRs (neueste zuerst)", async () => {
    server.use(
      http.get(`${API}/compare/${DEPLOYED}...main`, () =>
        HttpResponse.json({ status: "ahead", ahead_by: 3, commits: [commit(1, "server: A (#11)\n\nText"), commit(2, "ohne Nummer"), commit(3, "Merge pull request #12 from x/y\n\nB")] }),
      ),
      branch(),
      pull(11),
      pull(12, null),
    );
    const res = await provider().compareToBase(REPO, DEPLOYED, "main");
    expect(res.status).toBe("ahead");
    expect(res.aheadBy).toBe(3);
    expect(res.baseSha).toBe(MAIN_SHA);
    expect(res.commits.map((c) => c.pullNumber)).toEqual([11, undefined, 12]);
    expect(res.pulls.map((p) => [p.number, p.title, p.body])).toEqual([[12, "PR 12", ""], [11, "PR 11", "Text"]]);
  });

  it("blättert über mehrere Seiten, höchstens 250 Commits und 50 PRs; Text gekürzt", async () => {
    const page = (from: number, count: number) => Array.from({ length: count }, (_, i) => commit(from + i, `x (#${from + i})`));
    server.use(
      http.get(`${API}/compare/${DEPLOYED}...main`, ({ request }) => {
        const p = Number(new URL(request.url).searchParams.get("page"));
        return HttpResponse.json({ status: "ahead", ahead_by: 400, commits: p === 1 ? page(1, 100) : p === 2 ? page(101, 100) : page(201, 100) });
      }),
      branch(),
      http.get(`${API}/pulls/:n`, ({ params }) => HttpResponse.json({ ...prJson(), title: `PR ${String(params["n"])}`, html_url: "https://github.com/acme/widgets/pull/1", body: "y".repeat(10_000) })),
    );
    const res = await provider().compareToBase(REPO, DEPLOYED, "main");
    expect(res.commits).toHaveLength(250);
    expect(res.pulls).toHaveLength(50);
    expect(res.pulls[0]?.body.length).toBe(4000);
  });

  it("nicht lesbarer einzelner PR (404) wird übersprungen", async () => {
    server.use(
      http.get(`${API}/compare/${DEPLOYED}...main`, () => HttpResponse.json({ status: "ahead", ahead_by: 2, commits: [commit(1, "a (#1)"), commit(2, "b (#2)")] })),
      branch(),
      http.get(`${API}/pulls/1`, () => HttpResponse.json({ message: "Not Found" }, { status: 404 })),
      pull(2),
    );
    expect((await provider().compareToBase(REPO, DEPLOYED, "main")).pulls.map((p) => p.number)).toEqual([2]);
  });

  it.each([[404, /HTTP 404/], [403, /HTTP 403/]])("Fehler %i als ScmError, Token geschwärzt", async (status, pattern) => {
    server.use(http.get(`${API}/compare/${DEPLOYED}...main`, () => HttpResponse.json({ message: `kein Zugriff ${TOKEN}` }, { status })));
    const error = (await provider().compareToBase(REPO, DEPLOYED, "main").catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.status).toBe(status);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain(TOKEN);
  });

  it.each([404, 403])("Fehler %i bei der Branch-Abfrage als ScmError, Token geschwärzt", async (status) => {
    server.use(
      http.get(`${API}/compare/${DEPLOYED}...main`, () => HttpResponse.json({ status: "ahead", ahead_by: 1, commits: [commit(1, "a (#1)")] })),
      http.get(`${API}/branches/main`, () => HttpResponse.json({ message: `kein Zugriff ${TOKEN}` }, { status })),
    );
    const error = (await provider().compareToBase(REPO, DEPLOYED, "main").catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.status).toBe(status);
    expect(error.message).toContain(`HTTP ${status}`);
    expect(error.message).not.toContain(TOKEN);
  });

  it("403 bei einem einzelnen PR bricht den Vergleich ab (Token geschwärzt)", async () => {
    server.use(
      http.get(`${API}/compare/${DEPLOYED}...main`, () => HttpResponse.json({ status: "ahead", ahead_by: 2, commits: [commit(1, "a (#1)"), commit(2, "b (#2)")] })),
      branch(),
      http.get(`${API}/pulls/1`, () => HttpResponse.json({ message: `verboten ${TOKEN}` }, { status: 403 })),
      pull(2),
    );
    const error = (await provider().compareToBase(REPO, DEPLOYED, "main").catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.status).toBe(403);
    expect(error.message).not.toContain(TOKEN);
  });

  it("lehnt ungültige Commit-ID und Branch ab", async () => {
    await expect(provider().compareToBase(REPO, "../x", "main")).rejects.toBeInstanceOf(ScmError);
    await expect(provider().compareToBase(REPO, DEPLOYED, "a..b")).rejects.toBeInstanceOf(ScmError);
  });
});
