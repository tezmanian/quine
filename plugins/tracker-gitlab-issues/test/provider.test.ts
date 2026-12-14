import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GitLabIssuesProvider, TrackerError, parseApprovers, parseBaseUrl, parseRequesters, scrub } from "../src/index.js";

// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["glpat", "geheimes", "tracker", "token", "123"].join("-");
const BASE = "https://gitlab.test";
const P = `${BASE}/api/v4/projects/acme%2Fwidgets`;
const ID = "acme/widgets#5";
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Seen {
  method: string;
  url: string;
  token: string | null;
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

const rec = (fn: (request: Request) => Response | Promise<Response>) => async ({ request }: { request: Request }) => {
  const text = await request.clone().text();
  seen.push({ method: request.method, url: request.url, token: request.headers.get("private-token"), body: text === "" ? undefined : JSON.parse(text) });
  return fn(request);
};

const provider = (token: string = TOKEN, log: Logger = quiet, baseUrl: string = BASE) => new GitLabIssuesProvider({ secrets: async (n) => (n === "GITLAB_TOKEN" ? token : undefined), log, baseUrl });
const issue = (over: Record<string, unknown> = {}) => ({ iid: 5, web_url: `${BASE}/acme/widgets/-/issues/5`, title: "Titel", description: "Text", labels: ["quine"], updated_at: "2026-12-01T10:00:00Z", state: "opened", issue_type: "issue", ...over });
const link = (iid: number, full: string, state: string, type = "is_blocked_by") => ({ ...issue({ iid, state, web_url: `${BASE}/${full.split("#")[0]}/-/issues/${iid}` }), link_type: type, references: { full } });

describe("Prüfung von Konfiguration und Adresse", () => {
  it("Benutzernamen nach GitLab-Regeln", () => {
    expect(parseApprovers(["anna", "b.c-d_e", "x", "project_1_bot_abc"])).toEqual(["anna", "b.c-d_e", "x", "project_1_bot_abc"]);
    expect(parseRequesters(undefined)).toEqual([]);
    for (const bad of [["-x"], ["a b"], ["x[bot]"], [1], "anna"]) expect(() => parseApprovers(bad)).toThrow(TrackerError);
  });
  it("baseUrl: https; http nur für localhost", () => {
    const mk = (m: string): Error => new TrackerError(m);
    expect(parseBaseUrl("https://gitlab.example.org/", mk).host).toBe("gitlab.example.org");
    expect(parseBaseUrl("http://127.0.0.1:8080", mk).host).toBe("127.0.0.1:8080");
    for (const bad of [undefined, "", "http://gitlab.example.org", "https://u:p@x.test", "x"]) expect(() => parseBaseUrl(bad, mk)).toThrow(TrackerError);
  });
});

describe("listIssues", () => {
  it("fragt offene Issues mit Label und updated_after ab, folgt x-next-page und filtert Nicht-Issues", async () => {
    server.use(
      http.get(`${P}/issues`, rec((request) => {
        const q = new URL(request.url).searchParams;
        if (q.get("page") === "1") return HttpResponse.json([issue(), issue({ iid: 6, issue_type: "incident" })], { headers: { "x-next-page": "2" } });
        return HttpResponse.json([issue({ iid: 7, labels: ["quine", "bug"], description: null })], { headers: { "x-next-page": "" } });
      })),
    );
    const out = await provider().listIssues({ project: "acme/widgets", label: "quine", since: "2026-11-30T00:00:00Z" });
    expect(out.map((i) => i.externalId)).toEqual(["acme/widgets#5", "acme/widgets#7"]);
    expect(out[1]).toMatchObject({ labels: ["quine", "bug"], body: "", title: "Titel", updatedAt: "2026-12-01T10:00:00Z", url: `${BASE}/acme/widgets/-/issues/5` });
    expect(seen).toHaveLength(2);
    const q = new URL(seen[0]?.url ?? "").searchParams;
    expect(q.get("state")).toBe("opened");
    expect(q.get("issue_type")).toBe("issue");
    expect(q.get("labels")).toBe("quine");
    expect(q.get("updated_after")).toBe("2026-11-30T00:00:00Z");
    expect(seen[0]?.token).toBe(TOKEN);
  });

  it("verschachtelte Gruppen: der Projektpfad wird als ein Segment kodiert", async () => {
    server.use(http.get(`${BASE}/api/v4/projects/g%2Fu%2Fp/issues`, rec(() => HttpResponse.json([issue()]))));
    const out = await provider().listIssues({ project: "g/u/p", label: "quine" });
    expect(out[0]?.externalId).toBe("g/u/p#5");
    expect(new URL(seen[0]?.url ?? "").searchParams.has("updated_after")).toBe(false);
  });

  it("baseUrl mit Pfad", async () => {
    server.use(http.get(`${BASE}/gitlab/api/v4/projects/acme%2Fwidgets/issues`, rec(() => HttpResponse.json([]))));
    expect(await provider(TOKEN, quiet, `${BASE}/gitlab/`).listIssues({ project: "acme/widgets", label: "quine" })).toEqual([]);
  });

  it("leeres Label und ungültiges Projekt werden abgelehnt, ohne Aufruf", async () => {
    await expect(provider().listIssues({ project: "acme/widgets", label: " " })).rejects.toThrow(/label/);
    await expect(provider().listIssues({ project: "acme", label: "x" })).rejects.toThrow(TrackerError);
    expect(seen).toHaveLength(0);
  });
});

describe("comment, link, listComments", () => {
  it("comment und link schreiben Notizen; link maskiert den Titel und nimmt nur http(s)", async () => {
    server.use(http.post(`${P}/issues/5/notes`, rec(() => HttpResponse.json({ id: 1 }, { status: 201 }))));
    await provider().comment(ID, "Hallo");
    await provider().link(ID, "https://gitlab.test/acme/widgets/-/merge_requests/9", "Fix [x] (y)");
    expect(seen[0]?.body).toEqual({ body: "Hallo" });
    expect((seen[1]?.body as { body: string }).body).toBe("[Fix \\[x\\] \\(y\\)](https://gitlab.test/acme/widgets/-/merge_requests/9)\n\n<!-- quine:pr -->");
    await expect(provider().link(ID, "javascript:alert(1)", "x")).rejects.toThrow(/http/);
    await expect(provider().link(ID, "nix", "x")).rejects.toThrow(/URL/);
  });

  it("listComments: aufsteigend, ohne System-Notizen, Autor, Text, Zeit; since filtert; Paginierung", async () => {
    server.use(
      http.get(`${P}/issues/5/notes`, rec((request) => {
        if (new URL(request.url).searchParams.get("page") === "1") {
          return HttpResponse.json([{ id: 1, author: { username: "a" }, body: "alt", created_at: "2026-12-01T00:00:00Z", system: false }, { id: 2, author: { username: "gitlab" }, body: "added ~1 label", created_at: "2026-12-02T00:00:00Z", system: true }], { headers: { "x-next-page": "2" } });
        }
        return HttpResponse.json([{ id: 3, author: null, body: "neu", created_at: "2026-12-03T00:00:00Z" }]);
      })),
    );
    const all = await provider().listComments(ID);
    expect(all.map((c) => c.id)).toEqual(["1", "3"]);
    const q = new URL(seen[0]?.url ?? "").searchParams;
    expect([q.get("sort"), q.get("order_by")]).toEqual(["asc", "created_at"]);
    expect(await provider().listComments(ID, { since: "2026-12-02T00:00:00Z" })).toEqual([{ id: "3", author: "", body: "neu", createdAt: "2026-12-03T00:00:00Z" }]);
  });
});

describe("setStatus", () => {
  it("ein einziger PUT: Ziel-Label hinzufügen, fremde quine:-Labels entfernen, quine:pause und andere stehen lassen", async () => {
    server.use(
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ labels: ["quine", "quine:planning", "quine:queued", "quine:pause", "bug"] }))),
      http.put(`${P}/issues/5`, rec(() => HttpResponse.json(issue()))),
    );
    await provider().setStatus(ID, "running");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("PUT");
    expect(seen[0]?.body).toEqual({ add_labels: "quine:running", remove_labels: "quine:planning,quine:queued" });
  });

  it("vorhandenes Ziel-Label wird nicht noch einmal gesetzt; ohne Änderung kein Aufruf", async () => {
    server.use(
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ labels: ["quine:running", "quine:pause"] }))),
      http.put(`${P}/issues/5`, rec(() => HttpResponse.json(issue()))),
    );
    await provider().setStatus(ID, "running");
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["done", true],
    ["cancelled", true],
    ["running", false],
  ] as const)("Status %s schließt das Issue: %s", async (status, closes) => {
    server.use(
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ labels: ["quine:planning"] }))),
      http.put(`${P}/issues/5`, rec(() => HttpResponse.json(issue()))),
    );
    await provider().setStatus(ID, status);
    expect(seen).toHaveLength(1);
    expect((seen[0]?.body as Record<string, unknown>)["state_event"]).toBe(closes ? "close" : undefined);
    expect((seen[0]?.body as Record<string, unknown>)["add_labels"]).toBe(`quine:${status}`);
  });

  it("ein geschlossenes Issue mit Ziel-Label wird bei done nicht noch einmal geschlossen; bei anderen Status nicht geöffnet", async () => {
    server.use(
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ state: "closed", labels: ["quine:done"] }))),
      http.put(`${P}/issues/5`, rec(() => HttpResponse.json(issue()))),
    );
    await provider().setStatus(ID, "done");
    expect(seen).toHaveLength(0);
    await provider().setStatus(ID, "queued");
    expect(seen[0]?.body).toEqual({ add_labels: "quine:queued", remove_labels: "quine:done" });
  });

  it("Fehler 422 beim Schreiben wird zum TrackerError", async () => {
    server.use(
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue())),
      http.put(`${P}/issues/5`, () => HttpResponse.json({ message: "invalid" }, { status: 422 })),
    );
    await expect(provider().setStatus(ID, "queued")).rejects.toMatchObject({ status: 422 });
  });
});

describe("listLabelEvents", () => {
  it("add = gesetzt, remove = entfernt; gelöschte Labels entfallen; since filtert; älteste zuerst", async () => {
    server.use(
      http.get(`${P}/issues/5/resource_label_events`, () =>
        HttpResponse.json([
          { id: 3, action: "remove", label: { name: "quine:freigeben" }, user: { username: "bert" }, created_at: "2026-12-03T00:00:00Z" },
          { id: 1, action: "add", label: { name: "quine:freigeben" }, user: { username: "anna" }, created_at: "2026-12-02T00:00:00Z" },
          { id: 2, action: "add", label: null, user: { username: "x" }, created_at: "2026-12-02T12:00:00Z" },
          { id: 4, action: "add", label: { name: "bug" }, user: null, created_at: "2026-12-01T00:00:00Z" },
        ]),
      ),
    );
    expect(await provider().listLabelEvents(ID)).toEqual([
      { label: "bug", actor: "", action: "added", at: "2026-12-01T00:00:00Z" },
      { label: "quine:freigeben", actor: "anna", action: "added", at: "2026-12-02T00:00:00Z" },
      { label: "quine:freigeben", actor: "bert", action: "removed", at: "2026-12-03T00:00:00Z" },
    ]);
    expect(await provider().listLabelEvents(ID, { since: "2026-12-03T00:00:00Z" })).toHaveLength(1);
  });
});

describe("listBlockers", () => {
  it("Issue-Links is_blocked_by (auch aus anderen Projekten und Gruppen); andere Link-Typen entfallen; geschlossen gilt als erledigt", async () => {
    server.use(
      http.get(`${P}/issues/5/links`, () => HttpResponse.json([link(3, "acme/widgets#3", "opened"), link(4, "acme/sub/other#4", "closed"), link(8, "acme/widgets#8", "opened", "blocks"), link(9, "acme/widgets#9", "opened", "relates_to")])),
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ description: "ohne Zeile" }))),
    );
    expect(await provider().listBlockers(ID)).toEqual([{ externalId: "acme/widgets#3", closed: false }, { externalId: "acme/sub/other#4", closed: true, closeReason: "completed" }]);
  });

  it("ohne references.full: das Projekt kommt aus web_url, auch mit baseUrl-Pfad", async () => {
    server.use(
      http.get(`${BASE}/gl/api/v4/projects/acme%2Fwidgets/issues/5/links`, () => HttpResponse.json([{ iid: 4, state: "opened", link_type: "is_blocked_by", web_url: `${BASE}/gl/acme/sub/other/-/issues/4`, title: "t", updated_at: "x" }])),
      http.get(`${BASE}/gl/api/v4/projects/acme%2Fwidgets/issues/5`, () => HttpResponse.json(issue({ description: "" }))),
    );
    expect(await provider(TOKEN, quiet, `${BASE}/gl`).listBlockers(ID)).toEqual([{ externalId: "acme/sub/other#4", closed: false }]);
  });

  it("Free: Link-Schnittstelle fehlt (403/404/405/501), es gilt die Zeile Blocked by: im Text; unbekannte Nummern und der Selbstverweis entfallen", async () => {
    for (const status of [403, 404, 405, 501]) {
      const warn = vi.fn();
      server.use(
        http.get(`${P}/issues/5/links`, () => HttpResponse.json({ message: "nein" }, { status })),
        http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ description: "Text\nBlocked by: #12, #15, #99, #5" }))),
        http.get(`${P}/issues/12`, () => HttpResponse.json(issue({ iid: 12, state: "closed" }))),
        http.get(`${P}/issues/15`, () => HttpResponse.json(issue({ iid: 15, state: "opened" }))),
        http.get(`${P}/issues/99`, () => HttpResponse.json({ message: "404 Not found" }, { status: 404 })),
      );
      expect(await provider(TOKEN, { ...quiet, warn }).listBlockers(ID)).toEqual([{ externalId: "acme/widgets#12", closed: true, closeReason: "completed" }, { externalId: "acme/widgets#15", closed: false }]);
      expect(warn).toHaveBeenCalledTimes(1);
      server.resetHandlers();
    }
  });

  it("Links und Zeile zusammen, ohne Doppelte", async () => {
    server.use(
      http.get(`${P}/issues/5/links`, () => HttpResponse.json([link(12, "acme/widgets#12", "opened")])),
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ description: "Blocked by: #12, #13" }))),
      http.get(`${P}/issues/13`, () => HttpResponse.json(issue({ iid: 13, state: "opened" }))),
    );
    expect((await provider().listBlockers(ID)).map((b) => b.externalId)).toEqual(["acme/widgets#12", "acme/widgets#13"]);
  });

  it("Obergrenze: höchstens 50 Nummern aus dem Text werden geprüft", async () => {
    let gets = 0;
    server.use(
      http.get(`${P}/issues/5/links`, () => HttpResponse.json([])),
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ description: Array.from({ length: 80 }, (_, i) => `Blocked by: #${i + 10}`).join("\n") }))),
      http.get(new RegExp(`${P}/issues/\\d+$`), () => {
        gets++;
        return HttpResponse.json(issue({ state: "opened" }));
      }),
    );
    const out = await provider().listBlockers(ID);
    expect(out).toHaveLength(50);
    expect(gets).toBe(50);
  });

  it("andere Fehler beim Prüfen einer Nummer (403) sind Fehler; 401 bei den Links ebenso", async () => {
    server.use(
      http.get(`${P}/issues/5/links`, () => HttpResponse.json([])),
      http.get(`${P}/issues/5`, () => HttpResponse.json(issue({ description: "Blocked by: #12" }))),
      http.get(`${P}/issues/12`, () => HttpResponse.json({ message: "no" }, { status: 403 })),
    );
    await expect(provider().listBlockers(ID)).rejects.toMatchObject({ status: 403 });
    server.use(http.get(`${P}/issues/5/links`, () => HttpResponse.json({ message: "no" }, { status: 401 })));
    await expect(provider().listBlockers(ID)).rejects.toMatchObject({ status: 401 });
  });

  it("ein Link mit unlesbarer Projektangabe ist ein Fehler", async () => {
    server.use(http.get(`${P}/issues/5/links`, () => HttpResponse.json([{ iid: 4, state: "opened", link_type: "is_blocked_by", web_url: "https://gitlab.test/x", references: { full: "#4" } }])));
    await expect(provider().listBlockers(ID)).rejects.toThrow(/Projektangabe/);
  });
});

describe("Fehler", () => {
  it.each([
    [401, /ungültig oder abgelaufen \(GITLAB_TOKEN\)/],
    [403, /Berechtigung/],
    [404, /nicht gefunden/],
    [409, /HTTP 409/],
    [422, /HTTP 422/],
  ])("Status %i wird zu TrackerError mit Status, ohne Token", async (status, pattern) => {
    server.use(http.post(`${P}/issues/5/notes`, () => HttpResponse.json({ message: `nein ${TOKEN}` }, { status })));
    const error = (await provider().comment(ID, "x").catch((e: unknown) => e)) as TrackerError;
    expect(error).toBeInstanceOf(TrackerError);
    expect(error.status).toBe(status);
    expect(error.message).toMatch(pattern);
    expect(error.message).not.toContain(TOKEN);
  });

  it("Netzfehler, Weiterleitung, fehlendes Token und fehlende baseUrl", async () => {
    server.use(http.post(`${P}/issues/5/notes`, () => HttpResponse.error()));
    expect(((await provider().comment(ID, "x").catch((e: unknown) => e)) as TrackerError).message).toMatch(/nicht erreichbar/);
    server.use(http.post(`${P}/issues/5/notes`, () => new HttpResponse(null, { status: 307, headers: { location: "https://evil.test/" } })));
    await expect(provider().comment(ID, "x")).rejects.toThrow(/Weiterleitung/);
    await expect(provider("").comment(ID, "x")).rejects.toThrow(/GITLAB_TOKEN/);
    await expect(new GitLabIssuesProvider({ secrets: async () => TOKEN, log: quiet }).comment(ID, "x")).rejects.toThrow(/baseUrl/);
  });

  it("ungültige externalId: Fehler ohne API-Aufruf", async () => {
    await expect(provider().comment("kaputt", "x")).rejects.toThrow(TrackerError);
    expect(seen).toHaveLength(0);
  });

  it("scrub", () => expect(scrub(`x ${TOKEN} y`, TOKEN)).toBe("x *** y"));
});
