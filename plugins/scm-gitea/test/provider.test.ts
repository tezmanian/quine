import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GiteaProvider, ScmError, parseBaseUrl, parseRepoUrl, pullNumberOf, scrub, stripAnsi } from "../src/index.js";

// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["gitea", "geheimes", "test", "token", "123"].join("_");
const BASE = "https://git.test";
const API = `${BASE}/api/v1`;
const REPO = `${BASE}/acme/widgets`;
const R = `${API}/repos/acme/widgets`;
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

const provider = (token: string | undefined = TOKEN, log: Logger = quiet) =>
  new GiteaProvider({ secrets: async (n) => (n === "GITEA_TOKEN" ? token : undefined), log, baseUrl: BASE });
const prJson = (over: Record<string, unknown> = {}) => ({
  number: 7,
  html_url: `${REPO}/pulls/7`,
  state: "open",
  merged: false,
  merged_at: null,
  mergeable: true,
  merge_commit_sha: null,
  head: { sha: "a".repeat(40), ref: "quine/t1" },
  base: { ref: "main" },
  ...over,
});
const withRecord = (fn: (request: Request) => Response | Promise<Response>) => async ({ request }: { request: Request }) => {
  await record(request);
  return fn(request);
};

describe("parseBaseUrl und parseRepoUrl", () => {
  const mk = (m: string): Error => new ScmError(m);
  it("akzeptiert https und http nur für localhost", () => {
    expect(parseBaseUrl("https://git.example.org/", mk).href).toBe("https://git.example.org/");
    expect(parseBaseUrl("http://localhost:3000", mk).host).toBe("localhost:3000");
    expect(parseBaseUrl("https://h.test/gitea/", mk).pathname).toBe("/gitea");
  });
  it.each(["", undefined, "ftp://x.test", "http://git.example.org", "https://u:p@x.test", "https://x.test/?a=1", "https://x.test/#a", "kein url"])("lehnt baseUrl %s ab", (v) => {
    expect(() => parseBaseUrl(v, mk)).toThrow(ScmError);
  });

  const base = new URL(BASE);
  it.each([
    [REPO, { owner: "acme", repo: "widgets" }],
    [`${REPO}.git`, { owner: "acme", repo: "widgets" }],
    [`${REPO}/`, { owner: "acme", repo: "widgets" }],
  ])("akzeptiert %s", (url, expected) => expect(parseRepoUrl(url, base)).toEqual(expected));
  it.each([
    "http://git.test/acme/widgets",
    "https://github.com/acme/widgets",
    "https://git.test.evil.test/acme/widgets",
    "https://token@git.test/acme/widgets",
    "https://git.test:8443/acme/widgets",
    "https://git.test/acme",
    "https://git.test/acme/widgets/src/branch/main",
    "https://git.test/acme/widgets?x=1",
    "https://git.test/acme/widgets#f",
    "https://git.test/acme/..",
    "git@git.test:acme/widgets.git",
    "file:///tmp/repo",
    "/tmp/repo",
  ])("lehnt %s ab", (url) => expect(() => parseRepoUrl(url, base)).toThrow(ScmError));
  it("Pfadpräfix der baseUrl", () => {
    const sub = new URL("https://h.test/gitea");
    expect(parseRepoUrl("https://h.test/gitea/a/b", sub)).toEqual({ owner: "a", repo: "b" });
    expect(() => parseRepoUrl("https://h.test/a/b", sub)).toThrow(ScmError);
  });
});

describe("cloneUrl und gitAuth", () => {
  it("cloneUrl ohne Zugangsdaten", async () => {
    expect(await provider().cloneUrl(`${REPO}/`)).toBe(`${REPO}.git`);
  });
  it("gitAuth: Header über GIT_CONFIG_*, Token nie in URL oder Schlüssel", async () => {
    const { env } = await provider().gitAuth(REPO);
    expect(env["GIT_CONFIG_COUNT"]).toBe("1");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("http.https://git.test/.extraheader");
    expect(env["GIT_CONFIG_VALUE_0"]).toBe(`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`);
    expect(env["GIT_CONFIG_KEY_0"]).not.toContain(TOKEN);
  });
  it("ohne Token oder ohne baseUrl scheitert erst der Aufruf, mit klarer Meldung", async () => {
    await expect(provider("").gitAuth(REPO)).rejects.toThrow(/GITEA_TOKEN/);
    const p = new GiteaProvider({ secrets: async () => TOKEN, log: quiet });
    await expect(p.getPullRequest(REPO, 1)).rejects.toThrow(/baseUrl/);
  });
});

describe("Pull Requests", () => {
  it("openPullRequest schickt head, base, Titel, Text und das Token im Header (nicht in der URL)", async () => {
    server.use(http.post(`${R}/pulls`, withRecord(() => HttpResponse.json(prJson(), { status: 201 }))));
    const pr = await provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" });
    expect(pr).toEqual({ number: 7, url: `${REPO}/pulls/7`, state: "open", mergeable: true });
    expect(seen[0]).toMatchObject({ method: "POST", auth: `token ${TOKEN}`, body: { head: "quine/t1", base: "main", title: "T", body: "B" } });
    expect(seen[0]?.url).not.toContain(TOKEN);
  });

  it.each([409, 422])("openPullRequest: bei %i wird der vorhandene offene PR benutzt", async (code) => {
    server.use(
      http.post(`${R}/pulls`, () => HttpResponse.json({ message: "pull request already exists for these targets" }, { status: code })),
      http.get(`${R}/pulls`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("state")).toBe("open");
        return HttpResponse.json([prJson({ number: 3, head: { sha: "b".repeat(40), ref: "anderer" } }), prJson({ number: 9, html_url: `${REPO}/pulls/9` })]);
      }),
    );
    const pr = await provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" });
    expect(pr.number).toBe(9);
  });

  it("openPullRequest: 422 ohne vorhandenen PR bleibt ein Fehler mit Status", async () => {
    server.use(http.post(`${R}/pulls`, () => HttpResponse.json({ message: "no changes" }, { status: 422 })), http.get(`${R}/pulls`, () => HttpResponse.json([])));
    await expect(provider().openPullRequest({ repoUrl: REPO, branch: "x", base: "main", title: "T", body: "" })).rejects.toMatchObject({ status: 422 });
  });

  it("getPullRequest: open, closed, merged; mergeable nur bei offenen", async () => {
    const respond = (n: number, body: unknown) => http.get(`${R}/pulls/${n}`, () => HttpResponse.json(body as object));
    server.use(respond(1, prJson({ number: 1, mergeable: false })), respond(2, prJson({ number: 2, state: "closed" })), respond(3, prJson({ number: 3, state: "closed", merged: true, mergeable: false })));
    const p = provider();
    expect(await p.getPullRequest(REPO, 1)).toMatchObject({ state: "open", mergeable: false });
    expect(await p.getPullRequest(REPO, 2)).toEqual({ number: 2, url: `${REPO}/pulls/7`, state: "closed" });
    expect(await p.getPullRequest(REPO, 3)).toMatchObject({ state: "merged" });
    expect((await p.getPullRequest(REPO, 3)).mergeable).toBeUndefined();
  });

  it("comment schreibt unter die Nummer", async () => {
    server.use(http.post(`${R}/issues/7/comments`, withRecord(() => HttpResponse.json({ id: 1 }, { status: 201 }))));
    await provider().comment(REPO, 7, "Hallo");
    expect(seen[0]?.body).toEqual({ body: "Hallo" });
  });
});

describe("Fehler", () => {
  it.each([
    [401, /HTTP 401.*ungültig oder abgelaufen \(GITEA_TOKEN\)/],
    [403, /HTTP 403.*Berechtigung/],
    [404, /HTTP 404.*nicht gefunden/],
    [409, /HTTP 409/],
    [422, /HTTP 422/],
    [500, /HTTP 500/],
  ])("Status %i wird zu ScmError mit Status und klarer Meldung", async (status, pattern) => {
    server.use(http.get(`${R}/pulls/7`, () => HttpResponse.json({ message: "Gitea sagt nein" }, { status })));
    const error = await provider().getPullRequest(REPO, 7).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).status).toBe(status);
    expect((error as ScmError).message).toMatch(pattern);
    expect((error as ScmError).message).toContain("Gitea sagt nein");
  });

  it("das Token steht nie in der Meldung, auch wenn Gitea es zurückgibt (Klartext und Base64)", async () => {
    const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    server.use(http.get(`${R}/pulls/7`, () => HttpResponse.json({ message: `bad ${TOKEN} und ${b64}` }, { status: 403 })));
    const error = (await provider().getPullRequest(REPO, 7).catch((e: unknown) => e)) as ScmError;
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(b64);
    expect(error.message).toContain("***");
  });

  it("Netzfehler: nicht erreichbar, ohne Token", async () => {
    server.use(http.get(`${R}/pulls/7`, () => HttpResponse.error()));
    const error = (await provider().getPullRequest(REPO, 7).catch((e: unknown) => e)) as ScmError;
    expect(error.message).toMatch(/nicht erreichbar/);
    expect(error.message).not.toContain(TOKEN);
  });

  it("Weiterleitungen werden nie verfolgt (das Token geht nur an baseUrl)", async () => {
    let followed = false;
    server.use(
      http.get(`${R}/pulls/7`, () => new HttpResponse(null, { status: 302, headers: { location: "https://evil.test/x" } })),
      http.get("https://evil.test/x", () => {
        followed = true;
        return HttpResponse.json({});
      }),
    );
    await expect(provider().getPullRequest(REPO, 7)).rejects.toThrow(/Weiterleitung/);
    expect(followed).toBe(false);
  });

  it("ohne Token wird die API nicht gerufen", async () => {
    await expect(provider("").getPullRequest(REPO, 7)).rejects.toThrow(/GITEA_TOKEN/);
    expect(seen).toHaveLength(0);
  });

  it("scrub entfernt Token und Base64-Formen", () => {
    expect(scrub(`a ${TOKEN} b`, TOKEN)).toBe("a *** b");
    expect(scrub("x", undefined)).toBe("x");
  });

  it("Zeitlimit: jeder Aufruf hängt an einem Signal mit 30 s; ein abgelaufenes Signal bricht ab", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => AbortSignal.abort());
    try {
      server.use(http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson())));
      const error = (await provider().getPullRequest(REPO, 7).catch((e: unknown) => e)) as ScmError;
      expect(error.message).toMatch(/nicht erreichbar/);
      expect(spy).toHaveBeenCalledWith(30_000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Paginierung", () => {
  it("folgt dem next-Link, bis er fehlt", async () => {
    const pages: string[] = [];
    server.use(
      http.get(`${R}/pulls/7/files`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page");
        pages.push(`${page}/${new URL(request.url).searchParams.get("limit")}`);
        if (page === "1") return HttpResponse.json([{ filename: "a.ts", status: "modified" }, { filename: "neu.ts", status: "renamed", previous_filename: "alt.ts" }], { headers: { link: `<${R}/pulls/7/files?page=2>; rel="next"` } });
        return HttpResponse.json([{ filename: "b.ts", status: "added" }]);
      }),
    );
    expect(await provider().listPullRequestFiles(REPO, 7)).toEqual(["a.ts", "neu.ts", "alt.ts", "b.ts"]);
    expect(pages).toEqual(["1/50", "2/50"]);
  });

  it("listPullRequestFiles liefert höchstens 3000 Pfade", async () => {
    server.use(
      http.get(`${R}/pulls/7/files`, ({ request }) => {
        const page = Number(new URL(request.url).searchParams.get("page"));
        return HttpResponse.json(Array.from({ length: 50 }, (_, i) => ({ filename: `f${page}-${i}`, status: "added" })), { headers: { link: `<x>; rel="next"` } });
      }),
    );
    expect(await provider().listPullRequestFiles(REPO, 7)).toHaveLength(3000);
  });
});

describe("CI", () => {
  const sha = "a".repeat(40);
  it("getChecks: Commit-Status des Kopfes, Zuordnung der Zustände", async () => {
    server.use(
      http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson())),
      http.get(`${R}/commits/${sha}/status`, () =>
        HttpResponse.json({
          state: "failure",
          statuses: [
            { id: 1, context: "CI / test (push)", status: "failure", target_url: `${REPO}/actions/runs/12/jobs/0` },
            { id: 2, context: "lint", status: "success", target_url: "" },
            { id: 3, context: "slow", status: "pending", target_url: null },
            { id: 4, context: "warn", status: "warning" },
            { id: 5, context: "err", status: "error" },
            { id: 6, context: "skip", status: "skipped" },
          ],
        }),
      ),
    );
    const { headSha, runs } = await provider().getChecks(REPO, 7);
    expect(headSha).toBe(sha);
    expect(runs.map((r) => [r.id, r.status, r.conclusion])).toEqual([
      [`status:12:0:${sha}`, "completed", "failure"],
      [`status:${sha}:2`, "completed", "success"],
      [`status:${sha}:3`, "in_progress", undefined],
      [`status:${sha}:4`, "completed", "neutral"],
      [`status:${sha}:5`, "completed", "failure"],
      [`status:${sha}:6`, "completed", "skipped"],
    ]);
    expect(runs[0]?.name).toBe("CI / test (push)");
  });

  it("ohne Commit-Status: Rückfall auf Actions-Läufe; fehlt die Schnittstelle (404), ist die Liste leer", async () => {
    server.use(
      http.get(`${R}/commits/${sha}/status`, () => HttpResponse.json({ state: "", statuses: [] })),
      http.get(`${R}/actions/runs`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("head_sha")).toBe(sha);
        return HttpResponse.json({ workflow_runs: [{ id: 5, name: "ci", status: "completed", conclusion: "failure", html_url: "u" }, { id: 6, name: "b", status: "running" }, { id: 7, name: "c", status: "waiting" }, { id: 8, name: "d", status: "completed", conclusion: "weird" }] });
      }),
    );
    const runs = await provider().getCommitChecks(REPO, sha);
    expect(runs.map((r) => [r.id, r.status, r.conclusion])).toEqual([["run:5", "completed", "failure"], ["run:6", "in_progress", undefined], ["run:7", "queued", undefined], ["run:8", "completed", "neutral"]]);
    server.use(http.get(`${R}/actions/runs`, () => HttpResponse.json({ message: "not found" }, { status: 404 })));
    expect(await provider().getCommitChecks(REPO, sha)).toEqual([]);
  });

  it("getCommitChecks lehnt eine ungültige Commit-ID ab", async () => {
    await expect(provider().getCommitChecks(REPO, "../x")).rejects.toThrow(/Commit-ID/);
  });

  it("getCheckLog: Ende des Logs, ohne ANSI und Token; erste angeschnittene Zeile entfällt", async () => {
    server.use(
      http.get(`${R}/actions/runs/12/jobs`, () => HttpResponse.json({ jobs: [{ id: 40, name: "ok", conclusion: "success" }, { id: 41, name: "test", conclusion: "failure" }] })),
      http.get(`${R}/actions/jobs/41/logs`, () => new HttpResponse(`halbe zeile\n\u001b[31mFEHLER\u001b[0m mit ${TOKEN}\nletzte`, { headers: { "content-type": "text/plain" } })),
    );
    const log = await provider().getCheckLog(REPO, "run:12", { maxBytes: 40 });
    expect(log).not.toContain("\u001b");
    expect(log).not.toContain(TOKEN);
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(40);
    expect(log.endsWith("letzte")).toBe(true);
    const full = await provider().getCheckLog(REPO, "run:12", { maxBytes: 10_000 });
    expect(full).toContain("FEHLER mit ***");
  });

  it("getCheckLog für status:<lauf>:<job>: der Job mit dem Index; ohne Log-Schnittstelle klare Meldung", async () => {
    server.use(
      http.get(`${R}/actions/runs/12/jobs`, () => HttpResponse.json({ jobs: [{ id: 40 }, { id: 41 }] })),
      http.get(`${R}/actions/jobs/41/logs`, () => new HttpResponse("zweiter")),
    );
    expect(await provider().getCheckLog(REPO, "status:12:1", { maxBytes: 100 })).toBe("zweiter");
    server.use(http.get(`${R}/actions/jobs/41/logs`, () => HttpResponse.json({ message: "nf" }, { status: 404 })));
    await expect(provider().getCheckLog(REPO, "status:12:1", { maxBytes: 100 })).rejects.toThrow(/nicht abrufbar/);
    await expect(provider().getCheckLog(REPO, `status:${sha}:2`, { maxBytes: 100 })).rejects.toThrow(/kein Log/);
  });

  it("getCheckLog für status-ID mit SHA: löst die API-Lauf-ID über head_sha auf, auch wenn Run-Index und ID abweichen", async () => {
    let asked = "";
    server.use(
      http.get(`${R}/actions/runs`, ({ request }) => {
        asked = new URL(request.url).searchParams.get("head_sha") ?? "";
        return HttpResponse.json({ workflow_runs: [{ id: 901, run_number: 3 }, { id: 902, run_number: 12 }] });
      }),
      http.get(`${R}/actions/runs/902/jobs`, () => HttpResponse.json({ jobs: [{ id: 40 }, { id: 41 }] })),
      http.get(`${R}/actions/jobs/41/logs`, () => new HttpResponse(`Log mit ${TOKEN}`)),
    );
    const log = await provider().getCheckLog(REPO, `status:12:1:${sha}`, { maxBytes: 100 });
    expect(asked).toBe(sha);
    expect(log).toContain("Log mit ***");
    expect(log).not.toContain(TOKEN);
  });

  it("getCheckLog für status-ID: index_in_repo, einziger Lauf als Rückfall, sonst klare Meldung statt falschem Log", async () => {
    server.use(
      http.get(`${R}/actions/runs/7/jobs`, () => HttpResponse.json({ jobs: [{ id: 50 }] })),
      http.get(`${R}/actions/jobs/50/logs`, () => new HttpResponse("sieben")),
      http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 6, index_in_repo: 1 }, { id: 7, index_in_repo: 4 }] })),
    );
    expect(await provider().getCheckLog(REPO, `status:4:0:${sha}`, { maxBytes: 100 })).toBe("sieben");
    server.use(http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 7 }] })));
    expect(await provider().getCheckLog(REPO, `status:99:0:${sha}`, { maxBytes: 100 })).toBe("sieben");
    server.use(http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 6, run_number: 1 }, { id: 7, run_number: 2 }] })));
    await expect(provider().getCheckLog(REPO, `status:99:0:${sha}`, { maxBytes: 100 })).rejects.toThrow(/kein Actions-Lauf/);
    server.use(http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [] })));
    await expect(provider().getCheckLog(REPO, `status:99:0:${sha}`, { maxBytes: 100 })).rejects.toThrow(/kein Actions-Lauf/);
  });


  it("rerunFailedChecks startet nur fehlgeschlagene, abgeschlossene Läufe des Kopfes neu", async () => {
    server.use(
      http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson())),
      http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 5, status: "completed", conclusion: "failure" }, { id: 6, status: "completed", conclusion: "success" }, { id: 7, status: "in_progress" }] })),
      http.post(`${R}/actions/runs/5/rerun`, withRecord(() => new HttpResponse(null, { status: 204 }))),
    );
    await provider().rerunFailedChecks(REPO, 7);
    expect(seen.map((s) => s.url)).toEqual([`${R}/actions/runs/5/rerun`]);
  });

  it("rerunFailedChecks: Instanz ohne Neustart-Schnittstelle gibt eine klare Meldung", async () => {
    server.use(
      http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson())),
      http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 5, status: "completed", conclusion: "failure" }] })),
      http.post(`${R}/actions/runs/5/rerun`, () => HttpResponse.json({ message: "nf" }, { status: 404 })),
    );
    await expect(provider().rerunFailedChecks(REPO, 7)).rejects.toThrow(/Neustart/);
  });
});

describe("rerunCommitChecks", () => {
  it("startet nur fehlgeschlagene Läufe des angegebenen Commits neu", async () => {
    server.use(
      http.get(`${R}/actions/runs`, withRecord(() => HttpResponse.json({ workflow_runs: [{ id: 5, status: "completed", conclusion: "failure" }, { id: 6, status: "completed", conclusion: "success" }, { id: 7, status: "in_progress" }] }))),
      http.post(`${R}/actions/runs/5/rerun`, withRecord(() => new HttpResponse(null, { status: 204 }))),
    );
    await expect(provider().rerunCommitChecks(REPO, "def456")).resolves.toBe(1);
    expect(seen[0]?.url).toContain("def456");
    expect(seen.filter((x) => x.url.endsWith("/rerun")).map((x) => x.url)).toEqual([`${R}/actions/runs/5/rerun`]);
  });

  it("ohne fehlgeschlagenen Lauf: Rückgabe 0", async () => {
    server.use(http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 6, status: "completed", conclusion: "success" }] })));
    await expect(provider().rerunCommitChecks(REPO, "def456")).resolves.toBe(0);
  });

  it("Instanz ohne Neustart-Schnittstelle gibt eine klare Meldung", async () => {
    server.use(
      http.get(`${R}/actions/runs`, () => HttpResponse.json({ workflow_runs: [{ id: 5, status: "completed", conclusion: "failure" }] })),
      http.post(`${R}/actions/runs/5/rerun`, () => HttpResponse.json({ message: "nf" }, { status: 404 })),
    );
    await expect(provider().rerunCommitChecks(REPO, "def456")).rejects.toThrow(/Neustart/);
  });
});

describe("Review", () => {
  const permission = (map: Record<string, string>) =>
    http.get(`${R}/collaborators/:login/permission`, ({ params }) => {
      const p = map[String(params["login"])];
      return p === undefined ? HttpResponse.json({ message: "nf" }, { status: 404 }) : HttpResponse.json({ permission: p });
    });

  it("liefert Reviews, Zeilen-Kommentare und Unterhaltung nur von berechtigten Konten", async () => {
    server.use(
      permission({ anna: "write", gast: "read", boss: "admin" }),
      http.get(`${R}/pulls/7/reviews`, () =>
        HttpResponse.json([
          { id: 1, user: { login: "anna" }, state: "REQUEST_CHANGES", body: "bitte ändern", submitted_at: "2026-12-01T10:00:00Z" },
          { id: 2, user: { login: "gast" }, state: "APPROVED", body: "fremd", submitted_at: "2026-12-01T11:00:00Z" },
          { id: 3, user: { login: "acme" }, state: "APPROVED", body: "", submitted_at: "2026-12-01T12:00:00Z" },
          { id: 4, user: { login: "anna" }, state: "PENDING", body: "x", submitted_at: "2026-12-01T12:00:00Z" },
          { id: 5, user: { login: "anna" }, state: "COMMENT", body: "weg", dismissed: true, submitted_at: "2026-12-01T12:00:00Z" },
        ]),
      ),
      http.get(`${R}/pulls/7/reviews/1/comments`, () => HttpResponse.json([{ id: 10, user: { login: "anna" }, body: "hier", path: "a.ts", position: 12, created_at: "2026-12-01T10:00:00Z" }, { id: 11, user: { login: "gast" }, body: "fremd", path: "a.ts", position: 1, created_at: "2026-12-01T10:00:00Z" }])),
      http.get(`${R}/pulls/7/reviews/3/comments`, () => HttpResponse.json([])),
      http.get(`${R}/issues/7/comments`, () => HttpResponse.json([{ id: 20, user: { login: "boss" }, body: "unterhaltung", created_at: "2026-12-02T10:00:00Z" }, { id: 21, user: { login: "gast" }, body: "fremd", created_at: "2026-12-02T10:00:00Z" }])),
    );
    const out = await provider().listReviewFeedback(REPO, 7);
    expect(out).toEqual([
      { id: "1", author: "anna", kind: "review", state: "changes_requested", body: "bitte ändern", createdAt: "2026-12-01T10:00:00Z" },
      { id: "3", author: "acme", kind: "review", state: "approved", body: "", createdAt: "2026-12-01T12:00:00Z" },
      { id: "1:10", author: "anna", kind: "comment", body: "hier", path: "a.ts", line: 12, createdAt: "2026-12-01T10:00:00Z" },
      { id: "issue:20", author: "boss", kind: "comment", body: "unterhaltung", createdAt: "2026-12-02T10:00:00Z" },
    ]);
  });

  it("since filtert Reviews und Unterhaltung; ist die Berechtigung nicht prüfbar (403), werden Beiträge ausgelassen und es wird einmal gewarnt", async () => {
    const warn = vi.fn();
    server.use(
      http.get(`${R}/collaborators/:login/permission`, () => HttpResponse.json({ message: "no" }, { status: 403 })),
      http.get(`${R}/pulls/7/reviews`, () => HttpResponse.json([{ id: 1, user: { login: "anna" }, state: "COMMENT", body: "x", submitted_at: "2026-12-05T10:00:00Z" }, { id: 2, user: { login: "bert" }, state: "COMMENT", body: "y", submitted_at: "2026-12-05T10:00:00Z" }])),
      http.get(`${R}/issues/7/comments`, () => HttpResponse.json([])),
    );
    const out = await provider(TOKEN, { ...quiet, warn }).listReviewFeedback(REPO, 7, { since: "2026-12-04T00:00:00Z" });
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    const old = await provider().listReviewFeedback(REPO, 7, { since: "2026-12-06T00:00:00Z" });
    expect(old).toEqual([]);
  });
});

describe("Merge", () => {
  const sha = "a".repeat(40);
  it("squash mit erwartetem Kopf; liefert den Merge-Commit aus dem PR danach", async () => {
    let merged = false;
    server.use(
      http.get(`${R}/pulls/7`, () => HttpResponse.json(merged ? prJson({ state: "closed", merged: true, merge_commit_sha: "c".repeat(40) }) : prJson())),
      http.post(`${R}/pulls/7/merge`, withRecord(() => {
        merged = true;
        return new HttpResponse(null, { status: 200 });
      })),
    );
    const out = await provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: sha, title: "Titel (#7)" });
    expect(out).toEqual({ sha: "c".repeat(40) });
    expect(seen[0]?.body).toMatchObject({ Do: "squash", head_commit_id: sha, MergeTitleField: "Titel (#7)", delete_branch_after_merge: false });
  });

  it("anderer Kopf: 409, es wird nicht gemergt", async () => {
    server.use(http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson({ head: { sha: "d".repeat(40) } }))), http.post(`${R}/pulls/7/merge`, withRecord(() => new HttpResponse(null, { status: 200 }))));
    await expect(provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: sha })).rejects.toMatchObject({ status: 409 });
    expect(seen).toHaveLength(0);
  });

  it.each([
    [403, /Berechtigung/],
    [405, /nicht mergebar/],
    [409, /Kopf|Konflikt/],
    [422, /abgelehnt/],
  ])("Gitea antwortet %i: Meldung mit Status, ohne Token", async (status, pattern) => {
    server.use(http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson())), http.post(`${R}/pulls/7/merge`, () => HttpResponse.json({ message: `x ${TOKEN}` }, { status })));
    const error = (await provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: sha }).catch((e: unknown) => e)) as ScmError;
    expect(error.status).toBe(status);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain(TOKEN);
  });

  it("meldet Gitea keinen Merge, ist das ein Fehler", async () => {
    server.use(http.get(`${R}/pulls/7`, () => HttpResponse.json(prJson())), http.post(`${R}/pulls/7/merge`, () => new HttpResponse(null, { status: 200 })));
    await expect(provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: sha })).rejects.toThrow(/keinen Merge/);
  });
});

describe("Branches", () => {
  it("deleteBranch: nur quine-wip/*; 404 und 422 gelten als gelöscht", async () => {
    server.use(http.delete(`${R}/branches/quine-wip/abc`, withRecord(() => new HttpResponse(null, { status: 204 }))));
    await provider().deleteBranch(REPO, "quine-wip/abc");
    expect(seen[0]?.url).toBe(`${R}/branches/quine-wip/abc`);
    for (const bad of ["main", "quine-wip/", "quine-wip/../x", "quine/abc", "quine-wip/a b"]) await expect(provider().deleteBranch(REPO, bad)).rejects.toThrow(/quine-wip/);
    server.use(http.delete(`${R}/branches/quine-wip/weg`, () => HttpResponse.json({ message: "nf" }, { status: 404 })));
    await expect(provider().deleteBranch(REPO, "quine-wip/weg")).resolves.toBeUndefined();
    server.use(http.delete(`${R}/branches/quine-wip/err`, () => HttpResponse.json({ message: "no" }, { status: 403 })));
    await expect(provider().deleteBranch(REPO, "quine-wip/err")).rejects.toMatchObject({ status: 403 });
  });

  it("listBranches: filtert das Präfix, Datum des letzten Commits, paginiert; fremdes Präfix wird abgelehnt", async () => {
    server.use(
      http.get(`${R}/branches`, ({ request }) => {
        const page = new URL(request.url).searchParams.get("page");
        return page === "1"
          ? HttpResponse.json([{ name: "main", commit: { timestamp: "2026-12-01T00:00:00Z" } }, { name: "quine-wip/a", commit: { timestamp: "2026-12-02T00:00:00Z" } }], { headers: { link: "<x>; rel=\"next\"" } })
          : HttpResponse.json([{ name: "quine-wip/b", commit: { timestamp: "kaputt" } }]);
      }),
    );
    expect(await provider().listBranches(REPO, "quine-wip/")).toEqual([{ name: "quine-wip/a", committedAt: "2026-12-02T00:00:00Z" }, { name: "quine-wip/b" }]);
    await expect(provider().listBranches(REPO, "x/")).rejects.toThrow(/Präfix/);
  });

  it("getBranchHead: Standard-Branch oder genannter Branch", async () => {
    const sha = "e".repeat(40);
    server.use(http.get(R, () => HttpResponse.json({ default_branch: "trunk" })), http.get(`${R}/branches/trunk`, () => HttpResponse.json({ commit: { id: sha } })), http.get(`${R}/branches/feat/x`, () => HttpResponse.json({ commit: { id: "f".repeat(40) } })));
    expect(await provider().getBranchHead(REPO)).toEqual({ sha });
    expect(await provider().getBranchHead(REPO, "feat/x")).toEqual({ sha: "f".repeat(40) });
    await expect(provider().getBranchHead(REPO, "")).rejects.toThrow(/Branch/);
  });
});

describe("compareToBase", () => {
  const compare = (n: number, msgs: string[] = []) => ({ total_commits: n, commits: msgs.map((m, i) => ({ sha: `${i}`.repeat(40), commit: { message: m } })) });
  it("Status aus beiden Richtungen, PR-Nummern aus den Commits, PR-Texte gekürzt", async () => {
    server.use(
      http.get(`${R}/compare/abc1234...main`, () => HttpResponse.json(compare(2, ["Feature (#4)", "Merge pull request 'x' (#5) from a into main", "ohne"]))),
      http.get(`${R}/compare/main...abc1234`, () => HttpResponse.json(compare(0))),
      http.get(`${R}/branches/main`, () => HttpResponse.json({ commit: { id: "9".repeat(40) } })),
      http.get(`${R}/pulls/4`, () => HttpResponse.json({ title: "T4", html_url: "u4", body: "x".repeat(5000) })),
      http.get(`${R}/pulls/5`, () => HttpResponse.json({ message: "nf" }, { status: 404 })),
    );
    const out = await provider().compareToBase(REPO, "abc1234", "main");
    expect(out.status).toBe("ahead");
    expect(out.aheadBy).toBe(2);
    expect(out.baseSha).toBe("9".repeat(40));
    expect(out.commits.map((c) => c.pullNumber)).toEqual([4, 5, undefined]);
    expect(out.pulls).toHaveLength(1);
    expect(out.pulls[0]?.body).toHaveLength(4000);
  });
  it.each([
    [0, 0, "identical"],
    [0, 3, "behind"],
    [2, 3, "diverged"],
  ])("ahead %i / behind %i: %s", async (a, b, status) => {
    server.use(http.get(`${R}/compare/abc1234...main`, () => HttpResponse.json(compare(a))), http.get(`${R}/compare/main...abc1234`, () => HttpResponse.json(compare(b))), http.get(`${R}/branches/main`, () => HttpResponse.json({ commit: { id: "9".repeat(40) } })));
    expect((await provider().compareToBase(REPO, "abc1234", "main")).status).toBe(status);
  });
  it("lehnt ungültige Eingaben ab", async () => {
    await expect(provider().compareToBase(REPO, "zzz", "main")).rejects.toThrow(/Commit-ID/);
    await expect(provider().compareToBase(REPO, "abc1234", "a..b")).rejects.toThrow(/Branch/);
  });
});

describe("Hilfen", () => {
  it("pullNumberOf", () => {
    expect(pullNumberOf("Titel (#12)")).toBe(12);
    expect(pullNumberOf("Merge pull request 'x' (#13) from a into b")).toBe(13);
    expect(pullNumberOf("Nichts")).toBeUndefined();
  });
  it("stripAnsi", () => expect(stripAnsi("\u001b[1;31mrot\u001b[0m")).toBe("rot"));
});
