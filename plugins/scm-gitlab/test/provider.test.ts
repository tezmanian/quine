import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GitLabProvider, ScmError, parseBaseUrl, parseRepoUrl, pullNumberOf, scrub, stripAnsi } from "../src/index.js";

// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["glpat", "x".repeat(20)].join("-");
const BASE = "https://gitlab.test";
const API = `${BASE}/api/v4`;
const REPO = `${BASE}/acme/widgets`;
const P = `${API}/projects/acme%2Fwidgets`;
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const A = "a".repeat(40);
const B = "b".repeat(40);

interface Seen {
  method: string;
  url: string;
  token: string | null;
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
  seen.push({ method: request.method, url: request.url, token: request.headers.get("private-token"), auth: request.headers.get("authorization"), body: text === "" ? undefined : JSON.parse(text) });
}
const withRecord = (fn: (request: Request) => Response | Promise<Response>) => async ({ request }: { request: Request }) => {
  await record(request);
  return fn(request);
};

const provider = (token: string | undefined = TOKEN, log: Logger = quiet, base: string = BASE) =>
  new GitLabProvider({ secrets: async (n) => (n === "GITLAB_TOKEN" ? token : undefined), log, baseUrl: base, sleep: async () => {} });
const mrJson = (over: Record<string, unknown> = {}) => ({
  iid: 7,
  web_url: `${REPO}/-/merge_requests/7`,
  state: "opened",
  sha: A,
  source_branch: "quine/t1",
  target_branch: "main",
  merged_at: null,
  merge_commit_sha: null,
  has_conflicts: false,
  detailed_merge_status: "mergeable",
  ...over,
});
const err = (status: number, message: unknown = "boom") => HttpResponse.json({ message }, { status });
const pages = (data: unknown[][]) =>
  ({ request }: { request: Request }) => {
    const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
    return HttpResponse.json(data[page - 1] ?? [], { headers: { "x-next-page": page < data.length ? String(page + 1) : "" } });
  };

describe("parseBaseUrl und parseRepoUrl", () => {
  const mk = (m: string): Error => new ScmError(m);
  it("akzeptiert https und http nur für localhost", () => {
    expect(parseBaseUrl("https://gitlab.com/", mk).href).toBe("https://gitlab.com/");
    expect(parseBaseUrl("http://localhost:8080", mk).host).toBe("localhost:8080");
    expect(parseBaseUrl("https://h.test/gitlab/", mk).pathname).toBe("/gitlab");
  });
  it.each(["", undefined, "ftp://x.test", "http://gitlab.example.org", "https://u:p@x.test", "https://x.test/?a=1", "https://x.test/#a", "kein url"])("lehnt baseUrl %s ab", (v) => {
    expect(() => parseBaseUrl(v, mk)).toThrow(ScmError);
  });

  const base = new URL(BASE);
  it.each([
    [REPO, { namespace: "acme", project: "widgets", path: "acme/widgets" }],
    [`${REPO}.git`, { namespace: "acme", project: "widgets", path: "acme/widgets" }],
    [`${REPO}/`, { namespace: "acme", project: "widgets", path: "acme/widgets" }],
    [`${BASE}/a/b/c/proj`, { namespace: "a/b/c", project: "proj", path: "a/b/c/proj" }],
  ])("akzeptiert %s", (url, expected) => expect(parseRepoUrl(url, base)).toEqual(expected));
  it.each([
    "http://gitlab.test/acme/widgets",
    "https://github.com/acme/widgets",
    "https://gitlab.test.evil.test/acme/widgets",
    "https://token@gitlab.test/acme/widgets",
    "https://gitlab.test:8443/acme/widgets",
    "https://gitlab.test/acme",
    "https://gitlab.test/acme/widgets/-/merge_requests/1",
    "https://gitlab.test/acme/widgets?x=1",
    "https://gitlab.test/acme/widgets#f",
    "https://gitlab.test/acme/..",
    "https://gitlab.test/acme/widgets.git.git",
    "git@gitlab.test:acme/widgets.git",
    "file:///tmp/repo",
    "/tmp/repo",
  ])("lehnt %s ab", (url) => expect(() => parseRepoUrl(url, base)).toThrow(ScmError));
  it("Pfadpräfix der baseUrl", () => {
    const sub = new URL("https://h.test/gitlab");
    expect(parseRepoUrl("https://h.test/gitlab/a/b", sub)).toMatchObject({ path: "a/b" });
    expect(() => parseRepoUrl("https://h.test/a/b", sub)).toThrow(ScmError);
  });
});

describe("cloneUrl und gitAuth", () => {
  it("cloneUrl ohne Zugangsdaten, auch mit verschachtelter Gruppe", async () => {
    expect(await provider().cloneUrl(`${REPO}/`)).toBe(`${REPO}.git`);
    expect(await provider().cloneUrl(`${BASE}/g/sub/p`)).toBe(`${BASE}/g/sub/p.git`);
  });
  it("gitAuth: Header über GIT_CONFIG_*, Token nie in URL oder Schlüssel", async () => {
    const { env } = await provider().gitAuth(REPO);
    expect(env["GIT_CONFIG_COUNT"]).toBe("1");
    expect(env["GIT_CONFIG_KEY_0"]).toBe("http.https://gitlab.test/.extraheader");
    expect(env["GIT_CONFIG_VALUE_0"]).toBe(`AUTHORIZATION: basic ${Buffer.from(`oauth2:${TOKEN}`).toString("base64")}`);
    expect(env["GIT_CONFIG_KEY_0"]).not.toContain(TOKEN);
  });
  it("ohne Token oder ohne baseUrl scheitert erst der Aufruf, mit klarer Meldung", async () => {
    await expect(provider("").gitAuth(REPO)).rejects.toThrow(/GITLAB_TOKEN/);
    const p = new GitLabProvider({ secrets: async () => TOKEN, log: quiet });
    await expect(p.getPullRequest(REPO, 1)).rejects.toThrow(/baseUrl/);
  });
  it("baseUrl mit Pfad: API und Klon-URL unter dem Pfad", async () => {
    server.use(http.get("https://h.test/gitlab/api/v4/projects/acme%2Fwidgets/merge_requests/7", withRecord(() => HttpResponse.json(mrJson()))));
    const p = provider(TOKEN, quiet, "https://h.test/gitlab");
    expect((await p.getPullRequest("https://h.test/gitlab/acme/widgets", 7)).number).toBe(7);
    expect(await p.cloneUrl("https://h.test/gitlab/acme/widgets")).toBe("https://h.test/gitlab/acme/widgets.git");
    expect((await p.gitAuth("https://h.test/gitlab/acme/widgets")).env["GIT_CONFIG_KEY_0"]).toBe("http.https://h.test/gitlab/.extraheader");
  });
  it("verschachtelte Gruppen: die Projekt-ID ist der URL-kodierte Pfad", async () => {
    server.use(http.get(`${API}/projects/g%2Fsub%2Fp/merge_requests/3`, withRecord(() => HttpResponse.json(mrJson({ iid: 3 })))));
    expect((await provider().getPullRequest(`${BASE}/g/sub/p`, 3)).number).toBe(3);
    expect(seen[0]?.url).toContain("/projects/g%2Fsub%2Fp/");
  });
});

describe("Merge Requests", () => {
  it("openPullRequest schickt Branches, Titel, Text; das Token nur im Header PRIVATE-TOKEN (nicht in der URL)", async () => {
    server.use(http.post(`${P}/merge_requests`, withRecord(() => HttpResponse.json(mrJson(), { status: 201 }))));
    const pr = await provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" });
    expect(pr).toEqual({ number: 7, url: `${REPO}/-/merge_requests/7`, state: "open", mergeable: true });
    expect(seen[0]).toMatchObject({ method: "POST", token: TOKEN, auth: null, body: { source_branch: "quine/t1", target_branch: "main", title: "T", description: "B", remove_source_branch: false } });
    expect(seen[0]?.url).not.toContain(TOKEN);
  });

  it.each([409, 422])("openPullRequest: bei %i wird der vorhandene offene MR benutzt", async (code) => {
    server.use(
      http.post(`${P}/merge_requests`, () => err(code, ["Another open merge request already exists for this source branch: !7"])),
      http.get(`${P}/merge_requests`, withRecord(({ url }) => HttpResponse.json(url ? [mrJson({ source_branch: "andere" }), mrJson()] : []))),
    );
    const pr = await provider().openPullRequest({ repoUrl: REPO, branch: "quine/t1", base: "main", title: "T", body: "B" });
    expect(pr.number).toBe(7);
    expect(seen[0]?.url).toContain("state=opened");
    expect(seen[0]?.url).toContain("source_branch=quine%2Ft1");
  });

  it("openPullRequest: bei 409 ohne auffindbaren MR bleibt der Fehler", async () => {
    server.use(http.post(`${P}/merge_requests`, () => err(409)), http.get(`${P}/merge_requests`, () => HttpResponse.json([])));
    await expect(provider().openPullRequest({ repoUrl: REPO, branch: "x", base: "main", title: "T", body: "" })).rejects.toMatchObject({ status: 409 });
  });

  it.each([
    [mrJson({ state: "merged", merged_at: "2026-01-01T00:00:00Z" }), { state: "merged" }],
    [mrJson({ state: "closed" }), { state: "closed" }],
    [mrJson({ state: "locked" }), { state: "open", mergeable: true }],
    [mrJson({ has_conflicts: true, detailed_merge_status: "conflict" }), { state: "open", mergeable: false }],
    [mrJson({ detailed_merge_status: "ci_still_running" }), { state: "open", mergeable: true }],
    [mrJson({ detailed_merge_status: "need_rebase" }), { state: "open" }],
    [mrJson({ detailed_merge_status: undefined, merge_status: "can_be_merged" }), { state: "open", mergeable: true }],
    [mrJson({ detailed_merge_status: undefined, merge_status: "cannot_be_merged" }), { state: "open", mergeable: false }],
  ])("getPullRequest bildet den Zustand ab (%#)", async (data, expected) => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(data)));
    expect(await provider().getPullRequest(REPO, 7)).toMatchObject(expected);
  });

  it("getPullRequest: bei „checking“ wird neu abgefragt, danach ist mergeable bekannt", async () => {
    let n = 0;
    server.use(http.get(`${P}/merge_requests/7`, withRecord(() => HttpResponse.json(mrJson({ detailed_merge_status: ++n < 3 ? "checking" : "conflict", has_conflicts: n >= 3 })))));
    const pr = await provider().getPullRequest(REPO, 7);
    expect(pr.mergeable).toBe(false);
    expect(seen).toHaveLength(3);
    expect(seen[2]?.url).toContain("with_merge_status_recheck=true");
  });

  it("getPullRequest: bleibt es bei „checking“, ist mergeable unbekannt (nach begrenzt vielen Versuchen)", async () => {
    server.use(http.get(`${P}/merge_requests/7`, withRecord(() => HttpResponse.json(mrJson({ detailed_merge_status: "checking" })))));
    const pr = await provider().getPullRequest(REPO, 7);
    expect(pr.mergeable).toBeUndefined();
    expect(seen).toHaveLength(4);
  });

  it("comment schreibt eine Notiz", async () => {
    server.use(http.post(`${P}/merge_requests/7/notes`, withRecord(() => HttpResponse.json({ id: 1 }, { status: 201 }))));
    await provider().comment(REPO, 7, "Hallo");
    expect(seen[0]?.body).toEqual({ body: "Hallo" });
  });

  it("lehnt ungültige MR-Nummern ab", async () => {
    await expect(provider().getPullRequest(REPO, 0)).rejects.toThrow(/Nummer/);
    await expect(provider().comment(REPO, 1.5, "x")).rejects.toThrow(/Nummer/);
  });
});

describe("Review", () => {
  const note = (id: number, user: { id: number; username: string }, extra: Record<string, unknown> = {}) => ({ id, type: null, body: `n${id}`, system: false, author: user, created_at: "2026-01-02T00:00:00Z", ...extra });
  const dev = { id: 1, username: "dev" };
  const stranger = { id: 2, username: "fremd" };
  const guest = { id: 3, username: "gast" };

  function setup(members: Record<number, { access_level: number; state?: string } | number>) {
    server.use(
      http.get(`${P}/merge_requests/7/discussions`, () =>
        HttpResponse.json([
          { id: "d1", notes: [note(10, dev, { type: "DiffNote", position: { new_path: "src/a.ts", old_path: "src/a.ts", new_line: 12, old_line: null } }), note(11, stranger)] },
          { id: "d2", notes: [note(12, dev), note(13, dev, { system: true, body: "merged" }), note(14, guest, { created_at: "2025-01-01T00:00:00Z" })] },
        ]),
      ),
      http.get(`${P}/members/all/:id`, ({ params }) => {
        const m = members[Number(params["id"])];
        return m === undefined ? err(404) : typeof m === "number" ? err(m) : HttpResponse.json(m);
      }),
    );
  }

  it("liefert Beiträge von Developer und höher, lässt System-Notizen und Fremde aus", async () => {
    setup({ 1: { access_level: 30 }, 3: { access_level: 10 } });
    const out = await provider().listReviewFeedback(REPO, 7);
    expect(out).toEqual([
      { id: "d1:10", author: "dev", kind: "comment", body: "n10", path: "src/a.ts", line: 12, createdAt: "2026-01-02T00:00:00Z" },
      { id: "note:12", author: "dev", kind: "comment", body: "n12", createdAt: "2026-01-02T00:00:00Z" },
    ]);
  });

  it("since filtert nach dem Zeitpunkt; Mitgliedschaft wird je Konto nur einmal abgefragt", async () => {
    setup({ 1: { access_level: 50 }, 3: { access_level: 40 } });
    const out = await provider().listReviewFeedback(REPO, 7, { since: "2025-06-01T00:00:00Z" });
    expect(out.map((o) => o.id)).toEqual(["d1:10", "note:12"]);
    const out2 = await provider().listReviewFeedback(REPO, 7, { since: "2024-01-01T00:00:00Z" });
    expect(out2.map((o) => o.id)).toEqual(["d1:10", "note:12", "note:14"]);
  });

  it("ist die Mitgliedschaft nicht lesbar (403), entfallen die Beiträge, einmal Warnung statt Fehler", async () => {
    setup({ 1: 403, 3: 403 });
    const warn = vi.fn();
    const out = await provider(TOKEN, { ...quiet, warn }).listReviewFeedback(REPO, 7);
    expect(out).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(TOKEN);
  });

  it("ein gesperrtes Mitglied zählt nicht", async () => {
    setup({ 1: { access_level: 30, state: "blocked" } });
    expect(await provider().listReviewFeedback(REPO, 7)).toEqual([]);
  });
});

describe("CI", () => {
  const pipe = (id: number, over: Record<string, unknown> = {}) => ({ id, status: "success", ref: "quine/t1", source: "push", sha: A, web_url: `${REPO}/-/pipelines/${id}`, ...over });
  const job = (id: number, over: Record<string, unknown> = {}) => ({ id, name: `job${id}`, stage: "test", status: "success", allow_failure: false, web_url: `${REPO}/-/jobs/${id}`, ...over });

  function setup() {
    server.use(
      http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson())),
      http.get(`${P}/pipelines`, withRecord(() => HttpResponse.json([pipe(5, { status: "failed" }), pipe(4), pipe(9, { ref: "refs/merge-requests/7/head", source: "merge_request_event", status: "running" }), pipe(10, { ref: "empty", source: "push", status: "failed" })]))),
      http.get(`${P}/pipelines/5/jobs`, () => HttpResponse.json([job(51), job(52, { status: "failed" }), job(53, { status: "failed", allow_failure: true }), job(54, { status: "manual", allow_failure: true }), job(55, { status: "manual" }), job(56, { status: "canceled" }), job(57, { status: "pending" }), job(58, { status: "skipped" })])),
      http.get(`${P}/pipelines/9/jobs`, () => HttpResponse.json([job(91, { status: "running" })])),
      http.get(`${P}/pipelines/10/jobs`, () => HttpResponse.json([])),
    );
  }

  it("getChecks: Jobs der neuesten Pipeline je Ref und Quelle, Kopf aus dem MR", async () => {
    setup();
    const { headSha, runs } = await provider().getChecks(REPO, 7);
    expect(headSha).toBe(A);
    expect(seen[0]?.url).toContain("sha=");
    expect(runs.map((r) => [r.id, r.status, r.conclusion])).toEqual([
      ["pipeline:10", "completed", "failure"],
      ["job:91", "in_progress", undefined],
      ["job:51", "completed", "success"],
      ["job:52", "completed", "failure"],
      ["job:53", "completed", "neutral"],
      ["job:54", "completed", "neutral"],
      ["job:55", "completed", "action_required"],
      ["job:56", "completed", "cancelled"],
      ["job:57", "queued", undefined],
      ["job:58", "completed", "skipped"],
    ]);
    expect(runs.find((r) => r.id === "job:52")).toMatchObject({ name: "job52", url: `${REPO}/-/jobs/52` });
  });

  it("getCommitChecks prüft die Commit-ID; ohne Pipeline eine leere Liste", async () => {
    server.use(http.get(`${P}/pipelines`, () => HttpResponse.json([])));
    expect(await provider().getCommitChecks(REPO, B)).toEqual([]);
    await expect(provider().getCommitChecks(REPO, "../x")).rejects.toThrow(/Commit-ID/);
  });

  it("getChecks: MR ohne Kopf-Commit meldet klar", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson({ sha: null }))));
    await expect(provider().getChecks(REPO, 7)).rejects.toThrow(/Kopf-Commit/);
  });

  it("getCheckLog: job: liest das Ende, ohne ANSI und Abschnittsmarken, ohne Token", async () => {
    const text = `section_start:1700000000:step[collapsed=true]\r\u001b[0Kkopf\n\u001b[31mFehler\u001b[0m ${TOKEN}\nsection_end:1700000001:step\r\u001b[0Kende\n`;
    server.use(http.get(`${P}/jobs/52/trace`, withRecord(() => new HttpResponse(text, { headers: { "content-type": "text/plain" } }))));
    const log = await provider().getCheckLog(REPO, "job:52", { maxBytes: 10_000 });
    expect(log).toContain("Fehler ***");
    expect(log).not.toContain(TOKEN);
    expect(log).not.toContain("\u001b");
    expect(log).not.toContain("section_");
    expect(seen[0]?.token).toBe(TOKEN);
  });

  it("getCheckLog: nur das Ende bis maxBytes; pipeline: nimmt die fehlgeschlagenen Jobs", async () => {
    server.use(
      http.get(`${P}/pipelines/5/jobs`, () => HttpResponse.json([job(51), job(52, { status: "failed" }), job(53, { status: "failed" })])),
      http.get(`${P}/jobs/52/trace`, () => new HttpResponse("a".repeat(5000) + "\nENDE52\n")),
      http.get(`${P}/jobs/53/trace`, () => new HttpResponse("ENDE53\n")),
    );
    const log = await provider().getCheckLog(REPO, "pipeline:5", { maxBytes: 200 });
    expect(Buffer.byteLength(log)).toBeLessThanOrEqual(200);
    expect(log).toContain("ENDE53");
    const one = await provider().getCheckLog(REPO, "job:52", { maxBytes: 50 });
    expect(Buffer.byteLength(one)).toBeLessThanOrEqual(50);
    expect(one).toContain("ENDE52");
  });

  it("getCheckLog: fremde Ids und gelöschte Logs geben klare Meldungen", async () => {
    await expect(provider().getCheckLog(REPO, "status:1:2", { maxBytes: 100 })).rejects.toThrow(/kein Log/);
    await expect(provider().getCheckLog(REPO, "job:1/../2", { maxBytes: 100 })).rejects.toThrow(/kein Log/);
    server.use(http.get(`${P}/jobs/9/trace`, () => err(404)));
    await expect(provider().getCheckLog(REPO, "job:9", { maxBytes: 100 })).rejects.toThrow(/nicht abrufbar/);
  });

  it("rerunFailedChecks startet nur fehlgeschlagene Pipelines des Kopfes neu", async () => {
    setup();
    server.use(
      http.post(`${P}/pipelines/5/retry`, withRecord(() => HttpResponse.json(pipe(5, { status: "running" }), { status: 201 }))),
      http.post(`${P}/pipelines/10/retry`, withRecord(() => HttpResponse.json(pipe(10), { status: 201 }))),
    );
    await provider().rerunFailedChecks(REPO, 7);
    expect(seen.filter((s) => s.method === "POST").map((s) => s.url)).toEqual([`${P}/pipelines/10/retry`, `${P}/pipelines/5/retry`]);
  });

  it("rerunFailedChecks ohne fehlgeschlagene Pipeline: nichts passiert", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson())), http.get(`${P}/pipelines`, () => HttpResponse.json([pipe(4)])));
    await provider().rerunFailedChecks(REPO, 7);
    expect(seen).toHaveLength(0);
  });

  it("Paginierung über x-next-page: alle Seiten, endet bei leerem Wert", async () => {
    server.use(http.get(`${P}/pipelines`, async (info) => { await record(info.request); return pages([[pipe(1, { ref: "a" })], [pipe(2, { ref: "b" })], [pipe(3, { ref: "c" })]])(info); }), http.get(`${P}/pipelines/:id/jobs`, ({ params }) => HttpResponse.json([job(Number(params["id"]) * 10)])));
    const runs = await provider().getCommitChecks(REPO, A);
    expect(runs.map((r) => r.id)).toEqual(["job:30", "job:20", "job:10"]);
    expect(seen.map((s) => new URL(s.url).searchParams.get("page"))).toEqual(["1", "2", "3"]);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("per_page")).toBe("100");
  });
});

describe("Merge", () => {
  const merged = mrJson({ state: "merged", merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: B });

  it("prüft den Kopf, dann PUT …/merge mit sha und squash; liefert den Commit", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson())), http.put(`${P}/merge_requests/7/merge`, withRecord(() => HttpResponse.json(merged))));
    const res = await provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: A, title: "Titel (!7)" });
    expect(res).toEqual({ sha: B });
    expect(seen[0]?.body).toMatchObject({ sha: A, squash: true, squash_commit_message: "Titel (!7)", should_remove_source_branch: false, merge_when_pipeline_succeeds: false });
  });

  it("fehlt der Commit in der Antwort, wird der MR neu gelesen; Fast-Forward nutzt squash_commit_sha", async () => {
    let get = 0;
    server.use(
      http.get(`${P}/merge_requests/7`, () => HttpResponse.json(++get === 1 ? mrJson() : mrJson({ state: "merged", squash_commit_sha: B }))),
      http.put(`${P}/merge_requests/7/merge`, () => HttpResponse.json(mrJson({ state: "locked" }))),
    );
    expect(await provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: A })).toEqual({ sha: B });
  });

  it("meldet, wenn GitLab keinen Merge bestätigt", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson())), http.put(`${P}/merge_requests/7/merge`, () => HttpResponse.json(mrJson())));
    await expect(provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: A })).rejects.toThrow(/keinen Merge/);
  });

  it("geänderter Kopf: 409 ohne dass gemergt wird", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson({ sha: B }))), http.put(`${P}/merge_requests/7/merge`, withRecord(() => HttpResponse.json(merged))));
    await expect(provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: A })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Kopf") });
    expect(seen).toHaveLength(0);
  });

  it.each([
    [403, /Berechtigung/],
    [405, /nicht mergebar/],
    [406, /Konflikte/],
    [409, /Kopf/],
    [422, /abgelehnt/],
  ])("Merge-Fehler %i bekommt eine klare Meldung ohne Token", async (code, re) => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json(mrJson())), http.put(`${P}/merge_requests/7/merge`, () => err(code, `Token ${TOKEN} abgelehnt`)));
    const error = await provider().mergePullRequest(REPO, 7, { method: "squash", expectedHeadSha: A }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).status).toBe(code);
    expect((error as ScmError).message).toMatch(re);
    expect((error as ScmError).message).not.toContain(TOKEN);
  });
});

describe("Dateien, Branches, Vergleich", () => {
  it("listPullRequestFiles: neue und alte Pfade bei Umbenennung, paginiert", async () => {
    server.use(http.get(`${P}/merge_requests/7/diffs`, pages([[{ new_path: "a.ts", old_path: "a.ts" }, { new_path: "b.ts", old_path: "alt.ts", renamed_file: true }], [{ new_path: "c.ts", old_path: "c.ts" }]])));
    expect(await provider().listPullRequestFiles(REPO, 7)).toEqual(["a.ts", "b.ts", "alt.ts", "c.ts"]);
  });

  it("listPullRequestFiles: ältere Versionen ohne /diffs nutzen /changes", async () => {
    server.use(http.get(`${P}/merge_requests/7/diffs`, () => err(404)), http.get(`${P}/merge_requests/7/changes`, () => HttpResponse.json({ changes: [{ new_path: "x.ts", old_path: "x.ts" }] })));
    expect(await provider().listPullRequestFiles(REPO, 7)).toEqual(["x.ts"]);
  });

  it("deleteBranch löscht nur quine-wip/*; ein fehlender Branch gilt als gelöscht", async () => {
    server.use(http.delete(`${P}/repository/branches/quine-wip%2Fabc`, withRecord(() => new HttpResponse(null, { status: 204 }))), http.delete(`${P}/repository/branches/quine-wip%2Ffehlt`, () => err(404)));
    await provider().deleteBranch(REPO, "quine-wip/abc");
    await provider().deleteBranch(REPO, "quine-wip/fehlt");
    expect(seen).toHaveLength(1);
    for (const bad of ["main", "quine/t1", "quine-wip/", "quine-wip/../main", "quine-wip/a/b", "quine-wip/a b"]) {
      await expect(provider().deleteBranch(REPO, bad)).rejects.toThrow(/quine-wip/);
    }
    expect(seen).toHaveLength(1);
  });

  it("deleteBranch: andere Fehler (geschützt: 403/400) bleiben Fehler", async () => {
    server.use(http.delete(`${P}/repository/branches/quine-wip%2Fabc`, () => err(403)));
    await expect(provider().deleteBranch(REPO, "quine-wip/abc")).rejects.toMatchObject({ status: 403 });
  });

  it("listBranches sucht mit Präfix, filtert noch einmal und liefert das Datum", async () => {
    server.use(http.get(`${P}/repository/branches`, withRecord(() => HttpResponse.json([{ name: "quine-wip/a", commit: { committed_date: "2026-01-01T00:00:00.000Z" } }, { name: "xquine-wip/b" }, { name: "quine-wip/c", commit: {} }]))));
    expect(await provider().listBranches(REPO, "quine-wip/")).toEqual([{ name: "quine-wip/a", committedAt: "2026-01-01T00:00:00.000Z" }, { name: "quine-wip/c" }]);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("search")).toBe("^quine-wip/");
    await expect(provider().listBranches(REPO, "")).rejects.toThrow(/Präfix/);
  });

  it("getBranchHead: Standard-Branch über das Projekt, sonst der genannte (kodiert)", async () => {
    server.use(
      http.get(P, () => HttpResponse.json({ default_branch: "trunk" })),
      http.get(`${P}/repository/branches/trunk`, () => HttpResponse.json({ commit: { id: A } })),
      http.get(`${P}/repository/branches/feat%2Fx`, () => HttpResponse.json({ commit: { id: B } })),
    );
    expect(await provider().getBranchHead(REPO)).toEqual({ sha: A });
    expect(await provider().getBranchHead(REPO, "feat/x")).toEqual({ sha: B });
    await expect(provider().getBranchHead(REPO, "")).rejects.toThrow(/Branch/);
  });

  describe("compareToBase", () => {
    const c = (id: string, message: string, date: string) => ({ id, message, committed_date: date });
    function cmp(forward: unknown[], backward: unknown[]) {
      server.use(
        http.get(`${P}/repository/compare`, ({ request }) => {
          const from = new URL(request.url).searchParams.get("from");
          return HttpResponse.json({ commits: from === "abc1234" ? forward : backward });
        }),
        http.get(`${P}/repository/branches/main`, () => HttpResponse.json({ commit: { id: B } })),
        http.get(`${P}/merge_requests/5`, () => HttpResponse.json({ title: "Fünf", web_url: `${REPO}/-/merge_requests/5`, description: "x".repeat(5000) })),
        http.get(`${P}/merge_requests/6`, () => err(404)),
      );
    }
    it("ahead mit Commits (älteste zuerst) und MRs aus den Nachrichten", async () => {
      cmp([c("2".repeat(40), "Merge branch 'x' into 'main'\n\nSee merge request acme/widgets!6", "2026-01-02T00:00:00Z"), c("1".repeat(40), "Feature (!5)\n\nText", "2026-01-01T00:00:00Z")], []);
      const r = await provider().compareToBase(REPO, "abc1234", "main");
      expect(r).toMatchObject({ status: "ahead", aheadBy: 2, baseSha: B });
      expect(r.commits.map((x) => [x.sha.slice(0, 1), x.pullNumber])).toEqual([["1", 5], ["2", 6]]);
      expect(r.pulls).toHaveLength(1);
      expect(r.pulls[0]).toMatchObject({ number: 5, title: "Fünf" });
      expect(r.pulls[0]?.body.length).toBe(4000);
    });
    it.each([
      [[], [], "identical"],
      [[], [c("3".repeat(40), "x", "2026-01-01T00:00:00Z")], "behind"],
      [[c("3".repeat(40), "x", "2026-01-01T00:00:00Z")], [c("4".repeat(40), "y", "2026-01-01T00:00:00Z")], "diverged"],
    ])("Status %#", async (f, b, status) => {
      cmp(f, b);
      expect((await provider().compareToBase(REPO, "abc1234", "main")).status).toBe(status);
    });
    it("lehnt ungültige Eingaben ab", async () => {
      await expect(provider().compareToBase(REPO, "xyz", "main")).rejects.toThrow(/Commit-ID/);
      await expect(provider().compareToBase(REPO, "abc1234", "a..b")).rejects.toThrow(/Branch/);
    });
  });
});

describe("Fehler", () => {
  const get = () => provider().getPullRequest(REPO, 7);

  it.each([
    [401, /ungültig oder abgelaufen/],
    [403, /Berechtigung.*api/],
    [404, /nicht gefunden/],
    [500, /HTTP 500/],
  ])("HTTP %i: klare Meldung mit Status, ohne Token", async (code, re) => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.json({ error: `invalid ${TOKEN}` }, { status: code })));
    const error = await get().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).status).toBe(code);
    expect((error as ScmError).message).toMatch(re);
    expect((error as ScmError).message).not.toContain(TOKEN);
  });

  it("Fehlertext als Objekt (Feldfehler) wird lesbar", async () => {
    server.use(http.post(`${P}/merge_requests`, () => err(400, { title: ["fehlt"] })));
    await expect(provider().openPullRequest({ repoUrl: REPO, branch: "x", base: "main", title: "", body: "" })).rejects.toThrow(/fehlt/);
  });

  it("Netzfehler: klare Meldung ohne Token", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => HttpResponse.error()));
    const error = (await get().catch((e: unknown) => e)) as ScmError;
    expect(error).toBeInstanceOf(ScmError);
    expect(error.message).toMatch(/nicht erreichbar/);
    expect(error.message).not.toContain(TOKEN);
  });

  it("Weiterleitungen werden nie verfolgt; das Token geht nie an den Zielhost", async () => {
    let evil = 0;
    server.use(
      http.get(`${P}/merge_requests/7`, () => new HttpResponse(null, { status: 302, headers: { location: "https://evil.test/steal" } })),
      http.get("https://evil.test/steal", () => {
        evil++;
        return HttpResponse.json(mrJson());
      }),
    );
    await expect(get()).rejects.toThrow(/Weiterleitung/);
    expect(evil).toBe(0);
  });

  it("Antwort ohne JSON: klare Meldung", async () => {
    server.use(http.get(`${P}/merge_requests/7`, () => new HttpResponse("<html>Anmelden</html>", { headers: { "content-type": "text/html" } })));
    await expect(get()).rejects.toThrow(/kein JSON/);
  });

  it("ungültige repoUrl: kein Netzzugriff", async () => {
    await expect(provider().getPullRequest("https://evil.test/a/b", 1)).rejects.toThrow(/baseUrl/);
  });
});

describe("Hilfsfunktionen", () => {
  it("scrub entfernt Token und Base64-Formen", () => {
    const basic = Buffer.from(`oauth2:${TOKEN}`).toString("base64");
    expect(scrub(`a ${TOKEN} b ${basic}`, TOKEN)).toBe("a *** b ***");
    expect(scrub("text", undefined)).toBe("text");
  });
  it("stripAnsi", () => {
    expect(stripAnsi("\u001b[31mrot\u001b[0m \u001b]0;titel\u0007ok")).toBe("rot ok");
  });
  it("pullNumberOf", () => {
    expect(pullNumberOf("Titel (!12)")).toBe(12);
    expect(pullNumberOf("Merge branch 'a' into 'main'\n\nSee merge request g/p!34")).toBe(34);
    expect(pullNumberOf("Nur ein Commit")).toBeUndefined();
  });
});
