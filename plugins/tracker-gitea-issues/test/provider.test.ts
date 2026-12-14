import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GiteaIssuesProvider, TrackerError, parseApprovers, parseBaseUrl, parseBlockedBy, parseExternalId, parseProject, parseRequesters, scrub } from "../src/index.js";

// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["gitea", "geheimes", "tracker", "token", "123"].join("_");
const BASE = "https://git.test";
const R = `${BASE}/api/v1/repos/acme/widgets`;
const ID = "acme/widgets#5";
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
const rec = (fn: (request: Request) => Response | Promise<Response>) => async ({ request }: { request: Request }) => {
  await record(request);
  return fn(request);
};

const provider = (token: string = TOKEN, log: Logger = quiet) => new GiteaIssuesProvider({ secrets: async (n) => (n === "GITEA_TOKEN" ? token : undefined), log, baseUrl: BASE });
const issue = (over: Record<string, unknown> = {}) => ({ number: 5, html_url: `${BASE}/acme/widgets/issues/5`, title: "Titel", body: "Text", labels: [{ id: 1, name: "quine" }], updated_at: "2026-12-01T10:00:00Z", state: "open", ...over });

describe("Prüfung von Eingaben", () => {
  it("externalId und project", () => {
    expect(parseExternalId("a/b#12")).toEqual({ owner: "a", repo: "b", number: 12 });
    for (const bad of ["a/b", "a/b#0", "a/b#01", "a/b#x", "a#1", "a/b/c#1", "../x#1", "a/..#1"]) expect(() => parseExternalId(bad)).toThrow(TrackerError);
    expect(parseProject("a/b")).toEqual({ owner: "a", repo: "b" });
    expect(() => parseProject("a")).toThrow(TrackerError);
  });
  it("Logins nach Gitea-Regeln", () => {
    expect(parseApprovers(["anna", "b.c-d_e", "x"])).toEqual(["anna", "b.c-d_e", "x"]);
    expect(parseRequesters(undefined)).toEqual([]);
    for (const bad of [["-x"], ["a b"], ["x[bot]"], [1], "anna"]) expect(() => parseApprovers(bad)).toThrow(TrackerError);
  });
  it("baseUrl: https; http nur für localhost", () => {
    const mk = (m: string): Error => new TrackerError(m);
    expect(parseBaseUrl("https://git.example.org/", mk).host).toBe("git.example.org");
    expect(parseBaseUrl("http://127.0.0.1:3000", mk).host).toBe("127.0.0.1:3000");
    for (const bad of [undefined, "", "http://git.example.org", "https://u:p@x.test", "x"]) expect(() => parseBaseUrl(bad, mk)).toThrow(TrackerError);
  });
  it("parseBlockedBy: nur Zeilenanfang, nur #n, ohne Doppelte", () => {
    expect(parseBlockedBy("Text\nBlocked by: #12, #15\nblocked by:#12 #20; #21")).toEqual([12, 15, 20, 21]);
    expect(parseBlockedBy("Das ist Blocked by: #3 mitten im Satz")).toEqual([]);
    expect(parseBlockedBy("  Blocked by: #3")).toEqual([]);
    expect(parseBlockedBy("Blocked by: other/repo#4, #0, #x, #05, acme#6, #7")).toEqual([7]);
    expect(parseBlockedBy("Blocked by: #1\r\nBlocked by: #2")).toEqual([1, 2]);
    expect(parseBlockedBy(Array.from({ length: 80 }, (_, i) => `Blocked by: #${i + 1}`).join("\n"))).toHaveLength(50);
  });
});

describe("listIssues", () => {
  it("fragt offene Issues mit Label und since ab, folgt dem next-Link und filtert Pull Requests", async () => {
    const queries: URLSearchParams[] = [];
    server.use(
      http.get(`${R}/issues`, withAuth((request) => {
        const q = new URL(request.url).searchParams;
        queries.push(q);
        if (q.get("page") === "1") return HttpResponse.json([issue(), issue({ number: 6, pull_request: { merged: false } })], { headers: { link: `<${R}/issues?page=2>; rel="next"` } });
        return HttpResponse.json([issue({ number: 7, labels: [{ id: 1, name: "quine" }, { id: 2, name: "bug" }], body: null })]);
      })),
    );
    const out = await provider().listIssues({ project: "acme/widgets", label: "quine", since: "2026-11-30T00:00:00Z" });
    expect(out.map((i) => i.externalId)).toEqual(["acme/widgets#5", "acme/widgets#7"]);
    expect(out[1]).toMatchObject({ labels: ["quine", "bug"], body: "", title: "Titel", updatedAt: "2026-12-01T10:00:00Z" });
    expect(queries[0]?.get("state")).toBe("open");
    expect(queries[0]?.get("type")).toBe("issues");
    expect(queries[0]?.get("labels")).toBe("quine");
    expect(queries[0]?.get("since")).toBe("2026-11-30T00:00:00Z");
    expect(seen[0]?.auth).toBe(`token ${TOKEN}`);
  });
  it("leeres Label wird abgelehnt", async () => {
    await expect(provider().listIssues({ project: "acme/widgets", label: " " })).rejects.toThrow(/label/);
  });
});

function withAuth(fn: (request: Request) => Response | Promise<Response>) {
  return rec(fn);
}

describe("comment, link, listComments", () => {
  it("comment und link schreiben Kommentare; link maskiert den Titel und nimmt nur http(s)", async () => {
    server.use(http.post(`${R}/issues/5/comments`, rec(() => HttpResponse.json({ id: 1 }, { status: 201 }))));
    await provider().comment(ID, "Hallo");
    await provider().link(ID, "https://git.test/acme/widgets/pulls/9", "Fix [x] (y)");
    expect(seen[0]?.body).toEqual({ body: "Hallo" });
    expect((seen[1]?.body as { body: string }).body).toBe("[Fix \\[x\\] \\(y\\)](https://git.test/acme/widgets/pulls/9)\n\n<!-- quine:pr -->");
    await expect(provider().link(ID, "javascript:alert(1)", "x")).rejects.toThrow(/http/);
    await expect(provider().link(ID, "nix", "x")).rejects.toThrow(/URL/);
  });
  it("listComments: Autor, Text, Zeit; since filtert", async () => {
    server.use(http.get(`${R}/issues/5/comments`, () => HttpResponse.json([{ id: 1, user: { login: "a" }, body: "alt", created_at: "2026-12-01T00:00:00Z" }, { id: 2, user: null, body: "neu", created_at: "2026-12-03T00:00:00Z" }])));
    expect(await provider().listComments(ID)).toHaveLength(2);
    expect(await provider().listComments(ID, { since: "2026-12-02T00:00:00Z" })).toEqual([{ id: "2", author: "", body: "neu", createdAt: "2026-12-03T00:00:00Z" }]);
  });
});

describe("setStatus", () => {
  it("setzt genau das Label quine:<status>: legt es an, setzt es, entfernt fremde quine:-Labels, lässt quine:pause und andere stehen", async () => {
    server.use(
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ labels: [{ id: 1, name: "quine" }, { id: 2, name: "quine:planning" }, { id: 3, name: "quine:pause" }] }))),
      http.get(`${R}/labels`, () => HttpResponse.json([{ id: 1, name: "quine" }])),
      http.post(`${R}/labels`, rec(() => HttpResponse.json({ id: 9, name: "quine:running" }, { status: 201 }))),
      http.post(`${R}/issues/5/labels`, rec(() => HttpResponse.json([]))),
      http.delete(`${R}/issues/5/labels/2`, rec(() => new HttpResponse(null, { status: 204 }))),
    );
    await provider().setStatus(ID, "running");
    expect(seen.map((s) => `${s.method} ${s.url.replace(R, "")}`)).toEqual(["POST /labels", "POST /issues/5/labels", "DELETE /issues/5/labels/2"]);
    expect(seen[0]?.body).toMatchObject({ name: "quine:running", color: "#5319e7" });
    expect(seen[1]?.body).toEqual({ labels: [9] });
  });

  it("vorhandenes Ziel-Label: nichts setzen; fremdes bereits entferntes Label (404) ist kein Fehler; gleichzeitig angelegtes Label (422) wird gefunden", async () => {
    server.use(
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ labels: [{ id: 2, name: "quine:planning" }, { id: 4, name: "quine:running" }] }))),
      http.delete(`${R}/issues/5/labels/2`, rec(() => HttpResponse.json({ message: "nf" }, { status: 404 }))),
    );
    await provider().setStatus(ID, "running");
    expect(seen).toHaveLength(1);

    seen.length = 0;
    let listed = 0;
    server.use(
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ labels: [] }))),
      http.get(`${R}/labels`, () => HttpResponse.json(listed++ === 0 ? [] : [{ id: 11, name: "quine:queued" }])),
      http.post(`${R}/labels`, () => HttpResponse.json({ message: "exists" }, { status: 422 })),
      http.post(`${R}/issues/5/labels`, rec(() => HttpResponse.json([]))),
    );
    await provider().setStatus(ID, "queued");
    expect(seen[0]?.body).toEqual({ labels: [11] });
  });

  it.each([
    ["done", true],
    ["cancelled", true],
    ["running", false],
  ] as const)("Status %s schließt das Issue: %s", async (status, closes) => {
    server.use(
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ labels: [{ id: 7, name: `quine:${status}` }] }))),
      http.patch(`${R}/issues/5`, rec(() => HttpResponse.json(issue({ state: "closed" })))),
    );
    await provider().setStatus(ID, status);
    expect(seen.filter((s) => s.method === "PATCH").map((s) => s.body)).toEqual(closes ? [{ state: "closed" }] : []);
  });

  it("ein geschlossenes Issue wird bei done nicht noch einmal geschlossen", async () => {
    server.use(http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ state: "closed", labels: [{ id: 7, name: "quine:done" }] }))));
    await provider().setStatus(ID, "done");
    expect(seen).toHaveLength(0);
  });
});

describe("listLabelEvents", () => {
  it("nur Label-Einträge der Timeline; 1 = gesetzt, sonst entfernt; since filtert", async () => {
    server.use(
      http.get(`${R}/issues/5/timeline`, () =>
        HttpResponse.json([
          { type: "comment", body: "x", user: { login: "a" }, created_at: "2026-12-01T00:00:00Z" },
          { type: "label", body: "1", label: { name: "quine:freigeben" }, user: { login: "anna" }, created_at: "2026-12-02T00:00:00Z" },
          { type: "label", body: "", label: { name: "quine:freigeben" }, user: { login: "bert" }, created_at: "2026-12-03T00:00:00Z" },
          { type: "label", body: "1", label: null, user: { login: "x" }, created_at: "2026-12-03T00:00:00Z" },
        ]),
      ),
    );
    const all = await provider().listLabelEvents(ID);
    expect(all).toEqual([
      { label: "quine:freigeben", actor: "anna", action: "added", at: "2026-12-02T00:00:00Z" },
      { label: "quine:freigeben", actor: "bert", action: "removed", at: "2026-12-03T00:00:00Z" },
    ]);
    expect(await provider().listLabelEvents(ID, { since: "2026-12-03T00:00:00Z" })).toHaveLength(1);
  });
});

describe("listBlockers", () => {
  it("Abhängigkeiten der API (auch aus anderen Repos), geschlossen gilt als erledigt", async () => {
    server.use(
      http.get(`${R}/issues/5/dependencies`, () => HttpResponse.json([issue({ number: 3, state: "open", repository: { full_name: "acme/widgets" } }), issue({ number: 4, state: "closed", repository: { full_name: "acme/other" } })])),
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ body: "ohne Zeile" }))),
    );
    expect(await provider().listBlockers(ID)).toEqual([{ externalId: "acme/widgets#3", closed: false }, { externalId: "acme/other#4", closed: true, closeReason: "completed" }]);
  });

  it("Rückfall: ohne Abhängigkeiten im Repo (404) gilt die Zeile Blocked by: im Text; unbekannte Nummern entfallen mit Warnung", async () => {
    const warn = vi.fn();
    server.use(
      http.get(`${R}/issues/5/dependencies`, () => HttpResponse.json({ message: "dependencies disabled" }, { status: 404 })),
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ body: "Text\nBlocked by: #12, #15, #99, #5" }))),
      http.get(`${R}/issues/12`, () => HttpResponse.json(issue({ number: 12, state: "closed" }))),
      http.get(`${R}/issues/15`, () => HttpResponse.json(issue({ number: 15, state: "open" }))),
      http.get(`${R}/issues/99`, () => HttpResponse.json({ message: "nf" }, { status: 404 })),
    );
    expect(await provider(TOKEN, { ...quiet, warn }).listBlockers(ID)).toEqual([{ externalId: "acme/widgets#12", closed: true, closeReason: "completed" }, { externalId: "acme/widgets#15", closed: false }]);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("API und Zeile zusammen, ohne Doppelte", async () => {
    server.use(
      http.get(`${R}/issues/5/dependencies`, () => HttpResponse.json([issue({ number: 12, state: "open", repository: { full_name: "acme/widgets" } })])),
      http.get(`${R}/issues/5`, () => HttpResponse.json(issue({ body: "Blocked by: #12, #13" }))),
      http.get(`${R}/issues/13`, () => HttpResponse.json(issue({ number: 13, state: "open" }))),
    );
    expect((await provider().listBlockers(ID)).map((b) => b.externalId)).toEqual(["acme/widgets#12", "acme/widgets#13"]);
  });

  it("andere Fehler der Abhängigkeits-Schnittstelle (403) sind Fehler, kein stiller Rückfall", async () => {
    server.use(http.get(`${R}/issues/5/dependencies`, () => HttpResponse.json({ message: "no" }, { status: 403 })));
    await expect(provider().listBlockers(ID)).rejects.toMatchObject({ status: 403 });
  });
});

describe("Fehler", () => {
  it.each([
    [401, /ungültig oder abgelaufen \(GITEA_TOKEN\)/],
    [403, /Berechtigung/],
    [404, /nicht gefunden/],
    [409, /HTTP 409/],
    [422, /HTTP 422/],
  ])("Status %i wird zu TrackerError mit Status, ohne Token", async (status, pattern) => {
    server.use(http.post(`${R}/issues/5/comments`, () => HttpResponse.json({ message: `nein ${TOKEN}` }, { status })));
    const error = (await provider().comment(ID, "x").catch((e: unknown) => e)) as TrackerError;
    expect(error).toBeInstanceOf(TrackerError);
    expect(error.status).toBe(status);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain(TOKEN);
  });

  it("Netzfehler, Weiterleitung, fehlendes Token und fehlende baseUrl", async () => {
    server.use(http.post(`${R}/issues/5/comments`, () => HttpResponse.error()));
    expect(((await provider().comment(ID, "x").catch((e: unknown) => e)) as TrackerError).message).toMatch(/nicht erreichbar/);
    server.use(http.post(`${R}/issues/5/comments`, () => new HttpResponse(null, { status: 307, headers: { location: "https://evil.test/" } })));
    await expect(provider().comment(ID, "x")).rejects.toThrow(/Weiterleitung/);
    await expect(provider("").comment(ID, "x")).rejects.toThrow(/GITEA_TOKEN/);
    await expect(new GiteaIssuesProvider({ secrets: async () => TOKEN, log: quiet }).comment(ID, "x")).rejects.toThrow(/baseUrl/);
  });

  it("ungültige externalId: Fehler ohne API-Aufruf", async () => {
    await expect(provider().comment("kaputt", "x")).rejects.toThrow(TrackerError);
    expect(seen).toHaveLength(0);
  });

  it("scrub", () => expect(scrub(`x ${TOKEN} y`, TOKEN)).toBe("x *** y"));
});
