import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger, TaskStatus } from "@quine/plugin-sdk";
import { GithubIssuesProvider, TrackerError, parseExternalId, parseProject, scrub } from "../src/index.js";

const TOKEN = "ghp_geheimes_test_token_123";
const API = "https://api.github.com/repos/acme/widgets";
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
  return new GithubIssuesProvider({ secrets: async (n) => (n === "GITHUB_TOKEN" ? token : undefined), log: quiet });
};
const issueJson = (number: number, over: Record<string, unknown> = {}) => ({
  number,
  html_url: `https://github.com/acme/widgets/issues/${number}`,
  title: `Issue ${number}`,
  body: `Text ${number}`,
  state: "open",
  labels: [{ name: "quine" }],
  updated_at: "2026-12-01T10:00:00Z",
  ...over,
});
const calls = () => seen.map((s) => `${s.method} ${new URL(s.url).pathname.replace("/repos/acme/widgets", "")}`);

describe("Referenzen", () => {
  it("parseExternalId und parseProject akzeptieren gültige Werte", () => {
    expect(parseExternalId("acme/widgets#12")).toEqual({ owner: "acme", repo: "widgets", number: 12 });
    expect(parseProject("a-b/c.d_e")).toEqual({ owner: "a-b", repo: "c.d_e" });
  });
  it.each(["acme/widgets", "acme/widgets#0", "acme/widgets#-1", "acme/widgets#1.5", "acme/widgets#01", "acme/widgets#x", "acme#1", "a/b/c#1", "../x#1", "acme/..#1", "#1", "", "acme/widgets#1#2"])(
    "lehnt externalId %j ab",
    (id) => expect(() => parseExternalId(id)).toThrow(TrackerError),
  );
  it.each(["acme", "acme/", "/widgets", "a/b/c", "acme/..", "https://github.com/a/b", ""])("lehnt project %j ab", (p) => expect(() => parseProject(p)).toThrow(TrackerError));
});

describe("listIssues", () => {
  it("sendet Label, since, state=open und per_page; bildet auf TrackerIssue ab", async () => {
    server.use(
      http.get(`${API}/issues`, async ({ request }) => {
        await record(request);
        return HttpResponse.json([issueJson(3, { labels: ["quine", { name: "bug" }], body: null })]);
      }),
    );
    const issues = await provider().listIssues({ project: "acme/widgets", label: "quine", since: "2026-11-30T00:00:00Z" });
    const url = new URL(seen[0]?.url ?? "");
    expect(url.searchParams.get("labels")).toBe("quine");
    expect(url.searchParams.get("since")).toBe("2026-11-30T00:00:00Z");
    expect(url.searchParams.get("state")).toBe("open");
    expect(url.searchParams.get("per_page")).toBe("100");
    expect(seen[0]?.auth).toBe(`token ${TOKEN}`);
    expect(issues).toEqual([{ externalId: "acme/widgets#3", url: "https://github.com/acme/widgets/issues/3", title: "Issue 3", body: "", labels: ["quine", "bug"], updatedAt: "2026-12-01T10:00:00Z" }]);
  });

  it("ohne since wird kein since gesendet", async () => {
    server.use(http.get(`${API}/issues`, async ({ request }) => (await record(request), HttpResponse.json([]))));
    expect(await provider().listIssues({ project: "acme/widgets", label: "quine" })).toEqual([]);
    expect(new URL(seen[0]?.url ?? "").searchParams.has("since")).toBe(false);
  });

  it("folgt dem next-Link über mehrere Seiten, auch wenn eine Seite nur aus Pull Requests besteht", async () => {
    server.use(
      http.get(`${API}/issues`, async ({ request }) => {
        await record(request);
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        const next = (n: number) => `<${API}/issues?labels=quine&state=open&per_page=100&page=${n}>; rel="next"`;
        if (page === 1) return HttpResponse.json([issueJson(1), issueJson(2, { pull_request: { url: "x" } })], { headers: { link: next(2) } });
        if (page === 2) return HttpResponse.json([issueJson(3, { pull_request: { url: "x" } })], { headers: { link: next(3) } });
        return HttpResponse.json([issueJson(4)]);
      }),
    );
    const issues = await provider().listIssues({ project: "acme/widgets", label: "quine" });
    expect(issues.map((i) => i.externalId)).toEqual(["acme/widgets#1", "acme/widgets#4"]);
    expect(seen).toHaveLength(3);
  });

  it("ungültiges Projekt oder leeres Label: Fehler ohne Aufruf", async () => {
    await expect(provider().listIssues({ project: "acme", label: "x" })).rejects.toThrow(TrackerError);
    await expect(provider().listIssues({ project: "acme/widgets", label: " " })).rejects.toThrow(/label/);
    expect(seen).toEqual([]);
  });
});

describe("comment und link", () => {
  it("comment schreibt den Text an den richtigen Issue", async () => {
    server.use(http.post(`${API}/issues/12/comments`, async ({ request }) => (await record(request), HttpResponse.json({ id: 1 }, { status: 201 }))));
    await provider().comment("acme/widgets#12", "Hallo **Welt**");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.body).toEqual({ body: "Hallo **Welt**" });
  });

  it("link schreibt einen Markdown-Link mit maskiertem Titel", async () => {
    server.use(http.post(`${API}/issues/5/comments`, async ({ request }) => (await record(request), HttpResponse.json({ id: 1 }, { status: 201 }))));
    await provider().link("acme/widgets#5", "https://github.com/acme/widgets/pull/9", "Fix [x]\n*fett*");
    expect(seen[0]?.body).toEqual({ body: "[Fix \\[x\\] \\*fett\\*](https://github.com/acme/widgets/pull/9)\n\n<!-- quine:pr -->" });
  });

  it("lehnt ungültige externalId und URLs ab, ohne die API zu rufen", async () => {
    const p = provider();
    await expect(p.comment("kaputt", "x")).rejects.toThrow(TrackerError);
    await expect(p.link("acme/widgets#1", "javascript:alert(1)", "t")).rejects.toThrow(/http/);
    await expect(p.link("acme/widgets#1", "ftp://x.test/a", "t")).rejects.toThrow(/http/);
    await expect(p.link("acme/widgets#1", "kein url", "t")).rejects.toThrow(/URL/);
    await expect(p.link("x", "https://a.test", "t")).rejects.toThrow(TrackerError);
    expect(seen).toEqual([]);
  });
});

describe("listComments und listLabelEvents", () => {
  const next = (page: number) => `<${API}/issues/8/comments?page=${page}>; rel="next"`;
  const commentJson = (id: number, login: string | null, created: string, body = `Text ${id}`) => ({ id, user: login === null ? null : { login }, body, created_at: created, updated_at: created });
  const eventJson = (event: string, name: string | undefined, login: string | null, at: string) => ({ id: 1, event, actor: login === null ? null : { login }, label: name === undefined ? undefined : { name }, created_at: at });

  it("listComments: mappt Felder, folgt den Seiten, schickt since und per_page=100", async () => {
    server.use(
      http.get(`${API}/issues/8/comments`, async ({ request }) => {
        await record(request);
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        if (page === 1) return HttpResponse.json([commentJson(1, "alice", "2026-12-02T10:00:00Z")], { headers: { link: next(2) } });
        return HttpResponse.json([commentJson(2, null, "2026-12-03T10:00:00Z", "<!-- quine:plan -->")]);
      }),
    );
    const out = await provider().listComments("acme/widgets#8", { since: "2026-12-01T00:00:00Z" });
    expect(out).toEqual([
      { id: "1", author: "alice", body: "Text 1", createdAt: "2026-12-02T10:00:00Z" },
      { id: "2", author: "", body: "<!-- quine:plan -->", createdAt: "2026-12-03T10:00:00Z" },
    ]);
    expect(seen).toHaveLength(2);
    const first = new URL(seen[0]?.url ?? "").searchParams;
    expect(first.get("since")).toBe("2026-12-01T00:00:00Z");
    expect(first.get("per_page")).toBe("100");
    expect(seen.every((s) => s.auth === `token ${TOKEN}`)).toBe(true);
  });

  it("listComments ohne since schickt kein since; ältere Kommentare werden herausgefiltert", async () => {
    server.use(http.get(`${API}/issues/8/comments`, async ({ request }) => (await record(request), HttpResponse.json([commentJson(1, "a", "2026-11-01T00:00:00Z"), commentJson(2, "b", "2026-12-05T00:00:00Z")]))));
    expect(await provider().listComments("acme/widgets#8")).toHaveLength(2);
    expect(new URL(seen[0]?.url ?? "").searchParams.has("since")).toBe(false);
    expect((await provider().listComments("acme/widgets#8", { since: "2026-12-01T00:00:00Z" })).map((c) => c.id)).toEqual(["2"]);
  });

  it("listLabelEvents: nur labeled/unlabeled, mappt Label, Login, Aktion, Zeit; Seitenumbruch; since wird lokal gefiltert", async () => {
    server.use(
      http.get(`${API}/issues/8/events`, async ({ request }) => {
        await record(request);
        const page = Number(new URL(request.url).searchParams.get("page") ?? "1");
        const link = `<${API}/issues/8/events?page=2>; rel="next"`;
        if (page === 1) {
          return HttpResponse.json(
            [eventJson("labeled", "quine:freigeben", "alice", "2026-12-02T10:00:00Z"), eventJson("assigned", undefined, "alice", "2026-12-02T11:00:00Z"), eventJson("closed", undefined, "alice", "2026-12-02T12:00:00Z")],
            { headers: { link } },
          );
        }
        return HttpResponse.json([eventJson("unlabeled", "quine:freigeben", "quine-bot", "2026-12-03T10:00:00Z"), eventJson("labeled", "bug", null, "2026-12-04T10:00:00Z")]);
      }),
    );
    const all = await provider().listLabelEvents("acme/widgets#8");
    expect(all).toEqual([
      { label: "quine:freigeben", actor: "alice", action: "added", at: "2026-12-02T10:00:00Z" },
      { label: "quine:freigeben", actor: "quine-bot", action: "removed", at: "2026-12-03T10:00:00Z" },
      { label: "bug", actor: "", action: "added", at: "2026-12-04T10:00:00Z" },
    ]);
    expect(seen).toHaveLength(2);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("per_page")).toBe("100");
    expect((await provider().listLabelEvents("acme/widgets#8", { since: "2026-12-03T00:00:00Z" })).map((e) => e.action)).toEqual(["removed", "added"]);
  });

  it("Zeitlimit: eine hängende Antwort bricht nach dem Zeitlimit mit TrackerError ab", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(40));
    try {
      const hanging = ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
      const p = new GithubIssuesProvider({ secrets: async () => TOKEN, log: quiet, fetch: hanging });
      const error = (await p.listLabelEvents("acme/widgets#8").catch((e: unknown) => e)) as TrackerError;
      expect(error).toBeInstanceOf(TrackerError);
      expect(error.message).toMatch(/nicht erreichbar/);
      expect(error.message).not.toContain(TOKEN);
      expect(spy).toHaveBeenCalledWith(30_000);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([401, 403, 404])("Status %i: TrackerError mit Status, ohne Token", async (status) => {
    server.use(http.get(`${API}/issues/8/comments`, () => HttpResponse.json({ message: `Fehler ${TOKEN}` }, { status })), http.get(`${API}/issues/8/events`, () => HttpResponse.json({ message: "x" }, { status })));
    for (const call of [() => provider().listComments("acme/widgets#8"), () => provider().listLabelEvents("acme/widgets#8")]) {
      const error = (await call().catch((e: unknown) => e)) as TrackerError;
      expect(error).toBeInstanceOf(TrackerError);
      expect(error.status).toBe(status);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(error.message).not.toContain(TOKEN);
    }
  });

  it("ohne Token und bei ungültiger externalId wird die API nicht gerufen", async () => {
    await expect(provider(undefined).listComments("acme/widgets#8")).rejects.toThrow(/GITHUB_TOKEN ist nicht gesetzt/);
    await expect(provider("").listLabelEvents("acme/widgets#8")).rejects.toThrow(/nicht gesetzt/);
    await expect(provider().listComments("kaputt")).rejects.toThrow(TrackerError);
    await expect(provider().listLabelEvents("kaputt")).rejects.toThrow(TrackerError);
    expect(seen).toEqual([]);
  });
});

describe("setStatus", () => {
  /** Zustand des Issues und der Labels im Repo, verändert durch die Handler. */
  function mockRepo(opts: { labels: string[]; state?: string; existing?: string[]; createStatus?: number }) {
    const issue = { labels: [...opts.labels], state: opts.state ?? "open" };
    const repoLabels = new Set(opts.existing ?? []);
    server.use(
      http.get(`${API}/issues/4`, async ({ request }) => (await record(request), HttpResponse.json(issueJson(4, { labels: issue.labels.map((name) => ({ name })), state: issue.state })))),
      http.get(`${API}/labels/:name`, async ({ request, params }) => {
        await record(request);
        return repoLabels.has(decodeURIComponent(String(params["name"]))) ? HttpResponse.json({ name: params["name"] }) : HttpResponse.json({ message: "Not Found" }, { status: 404 });
      }),
      http.post(`${API}/labels`, async ({ request }) => {
        await record(request);
        if (opts.createStatus === 422) return HttpResponse.json({ message: "Validation Failed", errors: [{ resource: "Label", code: "already_exists", field: "name" }] }, { status: 422 });
        repoLabels.add((seen.at(-1)?.body as { name: string }).name);
        return HttpResponse.json({ name: "x" }, { status: 201 });
      }),
      http.post(`${API}/issues/4/labels`, async ({ request }) => {
        await record(request);
        issue.labels.push(...(seen.at(-1)?.body as { labels: string[] }).labels);
        return HttpResponse.json([]);
      }),
      http.delete(`${API}/issues/4/labels/:name`, async ({ request, params }) => {
        await record(request);
        const name = decodeURIComponent(String(params["name"]));
        if (name === "quine:weg") return HttpResponse.json({ message: "Label does not exist" }, { status: 404 });
        issue.labels = issue.labels.filter((l) => l !== name);
        return HttpResponse.json([]);
      }),
      http.patch(`${API}/issues/4`, async ({ request }) => {
        await record(request);
        const b = seen.at(-1)?.body as { state: string };
        issue.state = b.state;
        return HttpResponse.json(issueJson(4));
      }),
    );
    return { issue, repoLabels };
  }

  it("lässt das Schalter-Label quine:pause stehen, entfernt aber andere quine:-Labels", async () => {
    const { issue } = mockRepo({ labels: ["bug", "quine:pause", "quine:freigeben", "quine:planning"], existing: ["quine:running"] });
    await provider().setStatus("acme/widgets#4", "running");
    expect(issue.labels.sort()).toEqual(["bug", "quine:pause", "quine:running"]);
  });

  it("legt das fehlende Label an, setzt es und lässt fremde Labels stehen", async () => {
    const { issue, repoLabels } = mockRepo({ labels: ["bug"] });
    await provider().setStatus("acme/widgets#4", "planning");
    expect(calls()).toEqual(["GET /issues/4", "GET /labels/quine%3Aplanning", "POST /labels", "POST /issues/4/labels"]);
    expect(seen[2]?.body).toMatchObject({ name: "quine:planning" });
    expect(repoLabels.has("quine:planning")).toBe(true);
    expect(issue.labels.sort()).toEqual(["bug", "quine:planning"]);
  });

  it("ersetzt vorhandene quine:-Labels, fremde Labels bleiben", async () => {
    const { issue } = mockRepo({ labels: ["bug", "quine:new", "quine:triage", "quine-x"], existing: ["quine:running"] });
    await provider().setStatus("acme/widgets#4", "running");
    expect(issue.labels.sort()).toEqual(["bug", "quine-x", "quine:running"]);
    expect(calls()).not.toContain("POST /labels");
    // erst setzen, dann entfernen
    expect(calls().indexOf("POST /issues/4/labels")).toBeLessThan(calls().indexOf("DELETE /issues/4/labels/quine%3Anew"));
  });

  it("ist bei bereits korrektem Label idempotent: keine Schreibaufrufe", async () => {
    mockRepo({ labels: ["bug", "quine:planning"] });
    await provider().setStatus("acme/widgets#4", "planning");
    expect(calls()).toEqual(["GET /issues/4"]);
  });

  it("entfernt zusätzliche quine:-Labels, wenn das Ziel schon steht", async () => {
    const { issue } = mockRepo({ labels: ["quine:planning", "quine:new"] });
    await provider().setStatus("acme/widgets#4", "planning");
    expect(issue.labels).toEqual(["quine:planning"]);
  });

  it("toleriert 404 beim Entfernen und 422 already_exists beim Anlegen", async () => {
    const { issue } = mockRepo({ labels: ["quine:weg"], createStatus: 422 });
    await provider().setStatus("acme/widgets#4", "queued");
    expect(issue.labels).toContain("quine:queued");
  });

  it.each([
    ["done", "completed"],
    ["cancelled", "not_planned"],
  ] as [TaskStatus, string][])("schließt bei %s mit Grund %s", async (status, reason) => {
    const { issue } = mockRepo({ labels: [], existing: [`quine:${status}`] });
    await provider().setStatus("acme/widgets#4", status);
    expect(issue.state).toBe("closed");
    expect(seen.at(-1)?.body).toEqual({ state: "closed", state_reason: reason });
  });

  it("schließt ein schon geschlossenes Issue nicht erneut", async () => {
    mockRepo({ labels: ["quine:done"], state: "closed" });
    await provider().setStatus("acme/widgets#4", "done");
    expect(calls()).toEqual(["GET /issues/4"]);
  });

  it("schließt bei anderen Status nicht und öffnet nichts wieder", async () => {
    const { issue } = mockRepo({ labels: ["quine:done"], state: "closed", existing: ["quine:planning"] });
    await provider().setStatus("acme/widgets#4", "planning");
    expect(issue.state).toBe("closed");
    expect(calls().some((c) => c.startsWith("PATCH"))).toBe(false);
  });
});

describe("Fehler", () => {
  const cases: [number, RegExp][] = [
    [401, /HTTP 401.*Bad credentials.*ungültig oder abgelaufen/],
    [403, /HTTP 403.*Issues.*Read and write/],
    [404, /HTTP 404.*nicht gefunden/],
    [500, /HTTP 500/],
  ];
  it.each(cases)("Status %i hat eine klare Meldung ohne Token", async (status, pattern) => {
    server.use(http.post(`${API}/issues/1/comments`, () => HttpResponse.json({ message: status === 401 ? "Bad credentials" : "Antwort" }, { status })));
    const error = await provider().comment("acme/widgets#1", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as TrackerError).message).toMatch(pattern);
    expect((error as TrackerError).status).toBe(status);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(TOKEN);
  });

  it("Fehler bei listIssues und setStatus sind ebenfalls TrackerError", async () => {
    server.use(http.get(`${API}/issues`, () => HttpResponse.json({ message: "Not Found" }, { status: 404 })), http.get(`${API}/issues/1`, () => HttpResponse.json({ message: "Forbidden" }, { status: 403 })));
    await expect(provider().listIssues({ project: "acme/widgets", label: "q" })).rejects.toThrow(/HTTP 404/);
    await expect(provider().setStatus("acme/widgets#1", "done")).rejects.toThrow(/HTTP 403/);
  });

  it("API nicht erreichbar: Meldung ohne Token", async () => {
    server.use(http.post(`${API}/issues/1/comments`, () => HttpResponse.error()));
    const error = await provider().comment("acme/widgets#1", "x").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as TrackerError).message).toMatch(/nicht erreichbar/);
    expect((error as TrackerError).message).not.toContain(TOKEN);
  });

  it("steht das Token (oder seine Base64-Form) in der Antwort von GitHub, wird es unkenntlich gemacht", async () => {
    const b64 = Buffer.from(TOKEN).toString("base64");
    server.use(http.post(`${API}/issues/1/comments`, () => HttpResponse.json({ message: `Token ${TOKEN} abgelehnt, ${b64}` }, { status: 401 })));
    const error = (await provider().comment("acme/widgets#1", "x").catch((e: unknown) => e)) as TrackerError;
    expect(error.message).not.toContain(TOKEN);
    expect(error.message).not.toContain(b64);
    expect(error.message).toContain("***");
  });

  it("ohne Token wird die API gar nicht erst gerufen", async () => {
    await expect(provider(undefined).comment("acme/widgets#1", "x")).rejects.toThrow(/GITHUB_TOKEN ist nicht gesetzt/);
    await expect(provider("").listIssues({ project: "acme/widgets", label: "q" })).rejects.toThrow(/nicht gesetzt/);
    expect(seen).toEqual([]);
  });

  it("scrub entfernt Token und Base64-Formen", () => {
    const b64 = Buffer.from(`x-access-token:${TOKEN}`).toString("base64");
    expect(scrub(`a ${TOKEN} b ${b64} c`, TOKEN)).toBe("a *** b *** c");
    expect(scrub("nichts", undefined)).toBe("nichts");
  });
});

describe("listBlockers", () => {
  const blocker = (n: number, over: Record<string, unknown> = {}) => ({ number: n, state: "open", repository_url: "https://api.github.com/repos/acme/widgets", ...over });
  const PATH = `${API}/issues/5/dependencies/blocked_by`;

  it("ruft den richtigen Pfad, bildet externalId (auch für andere Repos) und closed aus state", async () => {
    server.use(
      http.get(PATH, async ({ request }) => {
        await record(request);
        return HttpResponse.json([blocker(31), blocker(7, { state: "closed", repository_url: "https://api.github.com/repos/other/lib" })]);
      }),
    );
    expect(await provider().listBlockers("acme/widgets#5")).toEqual([
      { externalId: "acme/widgets#31", closed: false },
      { externalId: "other/lib#7", closed: true },
    ]);
    expect(calls()).toEqual(["GET /issues/5/dependencies/blocked_by"]);
    expect(new URL(seen[0]?.url ?? "").searchParams.get("per_page")).toBe("100");
    expect(seen[0]?.auth).toBe(`token ${TOKEN}`);
  });

  it.each([
    ["completed", { closeReason: "completed" }],
    ["not_planned", { closeReason: "not_planned" }],
  ])("geschlossen mit state_reason %s: closeReason", async (reason, expected) => {
    server.use(http.get(PATH, () => HttpResponse.json([blocker(1, { state: "closed", state_reason: reason })])));
    expect(await provider().listBlockers("acme/widgets#5")).toEqual([{ externalId: "acme/widgets#1", closed: true, ...expected }]);
  });

  it.each([
    ["reopened", { state: "closed", state_reason: "reopened" }],
    ["fehlend", { state: "closed" }],
    ["unbekannt", { state: "closed", state_reason: "duplicate" }],
    ["offen mit completed", { state: "open", state_reason: "completed" }],
  ])("state_reason %s: kein closeReason (gilt nicht als erledigt)", async (_name, over) => {
    server.use(http.get(PATH, () => HttpResponse.json([blocker(1, over)])));
    const [b] = await provider().listBlockers("acme/widgets#5");
    expect(b).toBeDefined();
    expect("closeReason" in (b ?? {})).toBe(false);
  });

  it("folgt dem Seitenumbruch", async () => {
    server.use(
      http.get(PATH, async ({ request }) => {
        await record(request);
        const page = new URL(request.url).searchParams.get("page");
        if (page === "2") return HttpResponse.json([blocker(3)]);
        return HttpResponse.json([blocker(1), blocker(2)], { headers: { link: `<${PATH}?per_page=100&page=2>; rel="next"` } });
      }),
    );
    expect((await provider().listBlockers("acme/widgets#5")).map((b) => b.externalId)).toEqual(["acme/widgets#1", "acme/widgets#2", "acme/widgets#3"]);
    expect(seen).toHaveLength(2);
  });

  it("keine Blocker: leere Liste", async () => {
    server.use(http.get(PATH, () => HttpResponse.json([])));
    expect(await provider().listBlockers("acme/widgets#5")).toEqual([]);
  });

  it.each([
    ["fremder Host", { repository_url: "https://evil.example/repos/acme/widgets" }],
    ["kaputte repository_url", { repository_url: "kein url" }],
    ["fehlende repository_url", { repository_url: undefined }],
    ["falscher Pfad", { repository_url: "https://api.github.com/repos/acme" }],
    ["ungültige Nummer", { number: 0 }],
  ])("Antwort mit %s: TrackerError", async (_name, over) => {
    server.use(http.get(PATH, () => HttpResponse.json([blocker(1, over)])));
    await expect(provider().listBlockers("acme/widgets#5")).rejects.toThrow(TrackerError);
  });

  it.each([401, 403, 404])("Status %i: TrackerError mit Status, ohne Token", async (status) => {
    server.use(http.get(PATH, () => HttpResponse.json({ message: `Fehler ${TOKEN}` }, { status })));
    const error = (await provider().listBlockers("acme/widgets#5").catch((e: unknown) => e)) as TrackerError;
    expect(error).toBeInstanceOf(TrackerError);
    expect(error.status).toBe(status);
    expect(error.message).toContain("Blocker lesen");
    expect(error.message).not.toContain(TOKEN);
    if (status === 403) expect(error.message).toContain("Issues: Read");
  });

  it("Netzfehler: Meldung ohne Token", async () => {
    server.use(http.get(PATH, () => HttpResponse.error()));
    const error = (await provider().listBlockers("acme/widgets#5").catch((e: unknown) => e)) as TrackerError;
    expect(error).toBeInstanceOf(TrackerError);
    expect(error.message).toMatch(/nicht erreichbar/);
    expect(error.message).not.toContain(TOKEN);
  });

  it("Zeitlimit: eine hängende Antwort bricht ab", async () => {
    const real = AbortSignal.timeout.bind(AbortSignal);
    const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => real(40));
    try {
      const hanging = ((_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))) as typeof fetch;
      const p = new GithubIssuesProvider({ secrets: async () => TOKEN, log: quiet, fetch: hanging });
      const error = (await p.listBlockers("acme/widgets#5").catch((e: unknown) => e)) as TrackerError;
      expect(error).toBeInstanceOf(TrackerError);
      expect(error.message).toMatch(/nicht erreichbar/);
      expect(error.message).not.toContain(TOKEN);
    } finally {
      spy.mockRestore();
    }
  });

  it("ungültige externalId oder fehlendes Token: die API wird nicht gerufen", async () => {
    await expect(provider().listBlockers("kaputt")).rejects.toThrow(TrackerError);
    await expect(provider(undefined).listBlockers("acme/widgets#5")).rejects.toThrow(/nicht gesetzt/);
    expect(seen).toEqual([]);
  });
});

describe("Prioritäts-Labels", () => {
  it("setStatus lässt quine-prio:*-Labels stehen und entfernt nur andere quine:-Labels", async () => {
    const removed: string[] = [];
    server.use(
      http.get(`${API}/issues/4`, () => HttpResponse.json(issueJson(4, { labels: [{ name: "quine-prio:0" }, { name: "quine-prio:2" }, { name: "quine:planning" }, { name: "quine" }, { name: "bug" }] }))),
      http.get(`${API}/labels/:name`, () => HttpResponse.json({ name: "x" })),
      http.post(`${API}/issues/4/labels`, () => HttpResponse.json([])),
      http.delete(`${API}/issues/4/labels/:name`, ({ params }) => {
        removed.push(decodeURIComponent(String(params["name"])));
        return HttpResponse.json([]);
      }),
    );
    await provider().setStatus("acme/widgets#4", "queued");
    expect(removed).toEqual(["quine:planning"]);
  });
});
