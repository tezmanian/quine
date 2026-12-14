import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GithubIssuesProvider, TrackerError, UnsupportedError } from "../src/index.js";

const TOKEN = "ghp_geheimes_test_token_123";
const API = "https://api.github.com/repos/acme/widgets";
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

interface Seen {
  method: string;
  path: string;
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

async function rec(request: Request): Promise<void> {
  const text = await request.clone().text();
  seen.push({ method: request.method, path: new URL(request.url).pathname.replace("/repos/acme/widgets", ""), body: text === "" ? undefined : JSON.parse(text) });
}
const provider = () => new GithubIssuesProvider({ secrets: async (n) => (n === "GITHUB_TOKEN" ? TOKEN : undefined), log: quiet });
const types = [{ id: 1, name: "Task" }, { id: 2, name: "Bug" }];
const statuses = [
  { id: "a", name: "Todo", category: "todo" },
  { id: "b", name: "Done", category: "done" },
];
const get = (path: string, status: number, data: unknown) =>
  http.get(`${API}${path}`, async ({ request }) => {
    await rec(request);
    return HttpResponse.json(data as object, { status });
  });
const send = (method: "post" | "patch", path: string, status: number, data: unknown = {}) =>
  http[method](`${API}${path}`, async ({ request }) => {
    await rec(request);
    return HttpResponse.json(data as object, { status });
  });

describe("capabilities", () => {
  it("meldet Typen und Status, wenn die Endpunkte antworten", async () => {
    server.use(get("/issue-types", 200, types), get("/planning-statuses", 200, statuses));
    expect(await provider().capabilities("acme/widgets")).toEqual({ createIssue: true, subIssues: true, blockers: true, issueTypes: true, nativeStatus: true });
  });
  it("404 auf die Listen heißt nicht vorhanden", async () => {
    server.use(get("/issue-types", 404, { message: "Not Found" }), get("/planning-statuses", 404, { message: "Not Found" }));
    const c = await provider().capabilities("acme/widgets");
    expect(c).toMatchObject({ issueTypes: false, nativeStatus: false, createIssue: true });
  });
  it("401 ist ein Fehler ohne Token im Text", async () => {
    server.use(get("/issue-types", 401, { message: `Bad credentials ${TOKEN}` }), get("/planning-statuses", 200, statuses));
    const error = await provider().capabilities("acme/widgets").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as TrackerError).status).toBe(401);
  });
});

describe("Listen", () => {
  it("listIssueTypes und listNativeStatuses", async () => {
    server.use(get("/issue-types", 200, types), get("/planning-statuses", 200, statuses));
    expect(await provider().listIssueTypes("acme/widgets")).toEqual([{ name: "Task" }, { name: "Bug" }]);
    expect(await provider().listNativeStatuses("acme/widgets")).toEqual([
      { name: "Todo", category: "todo" },
      { name: "Done", category: "done" },
    ]);
  });
  it("404 ⇒ leere Liste, 403 ⇒ Fehler", async () => {
    server.use(get("/issue-types", 404, {}), get("/planning-statuses", 403, { message: "forbidden" }));
    expect(await provider().listIssueTypes("acme/widgets")).toEqual([]);
    await expect(provider().listNativeStatuses("acme/widgets")).rejects.toMatchObject({ status: 403 });
  });
});

describe("createIssue", () => {
  const created = { number: 7, html_url: "https://github.com/acme/widgets/issues/7" };
  it("legt Labels an, löst den Meilenstein per Titel auf und setzt den Typ", async () => {
    server.use(
      get("/labels/neu", 404, {}),
      send("post", "/labels", 201),
      get("/milestones", 200, [{ number: 3, title: "v1" }]),
      get("/issue-types", 200, types),
      send("post", "/issues", 201, created),
    );
    const r = await provider().createIssue("acme/widgets", { title: "T", body: "B", labels: ["neu", "neu"], milestone: "v1", type: "bug" });
    expect(r).toEqual({ externalId: "acme/widgets#7", url: created.html_url });
    expect(seen.find((s) => s.method === "POST" && s.path === "/issues")?.body).toEqual({ title: "T", body: "B", labels: ["neu"], milestone: 3, type: "Bug" });
  });
  it("löst den Meilenstein per Nummer auf", async () => {
    server.use(get("/milestones", 200, [{ number: 3, title: "v1" }]), send("post", "/issues", 201, created));
    await provider().createIssue("acme/widgets", { title: "T", body: "", milestone: "3" });
    expect((seen.find((s) => s.path === "/issues")?.body as { milestone: number }).milestone).toBe(3);
  });
  it("unbekannter Meilenstein ⇒ klarer Fehler, kein Issue", async () => {
    server.use(get("/milestones", 200, [{ number: 3, title: "v1" }]));
    await expect(provider().createIssue("acme/widgets", { title: "T", body: "", milestone: "v9" })).rejects.toThrow(/Meilenstein „v9“ nicht gefunden/);
    expect(seen.some((s) => s.method === "POST")).toBe(false);
  });
  it("ohne Issue Types im Repo wird der Typ ausgelassen", async () => {
    server.use(get("/issue-types", 404, {}), send("post", "/issues", 201, created));
    await provider().createIssue("acme/widgets", { title: "T", body: "", type: "Bug" });
    expect(seen.find((s) => s.path === "/issues")?.body).not.toHaveProperty("type");
  });
  it("unbekannter Typ ⇒ Fehler mit gültigen Namen", async () => {
    server.use(get("/issue-types", 200, types));
    await expect(provider().createIssue("acme/widgets", { title: "T", body: "", type: "Epic" })).rejects.toThrow(/gültig: Task, Bug/);
  });
  it("422 beim Anlegen ist ein echter Fehler", async () => {
    server.use(send("post", "/issues", 422, { message: "Validation Failed" }));
    const e = await provider().createIssue("acme/widgets", { title: "T", body: "" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e).not.toBeInstanceOf(UnsupportedError);
    expect((e as TrackerError).status).toBe(422);
  });
  it("403 ohne Token im Text", async () => {
    server.use(send("post", "/issues", 403, { message: `no ${TOKEN}` }));
    const e = (await provider().createIssue("acme/widgets", { title: "T", body: "" }).catch((x: unknown) => x)) as Error;
    expect(e.message).toContain("403");
    expect(e.message).not.toContain(TOKEN);
  });
  it("leerer Titel", async () => {
    await expect(provider().createIssue("acme/widgets", { title: " ", body: "" })).rejects.toThrow(/title/);
  });
});

describe("Sub-Issues und Blocker", () => {
  it("addSubIssue liest die Id des Kindes und schreibt sie ans Elternticket", async () => {
    server.use(get("/issues/2", 200, { id: 9002, number: 2 }), send("post", "/issues/1/sub_issues", 201));
    await provider().addSubIssue("acme/widgets#1", "acme/widgets#2");
    expect(seen.find((s) => s.method === "POST")).toMatchObject({ path: "/issues/1/sub_issues", body: { sub_issue_id: 9002 } });
  });
  it("addBlocker schreibt issue_id", async () => {
    server.use(get("/issues/5", 200, { id: 9005, number: 5 }), send("post", "/issues/1/dependencies/blocked_by", 201));
    await provider().addBlocker("acme/widgets#1", "acme/widgets#5");
    expect(seen.find((s) => s.method === "POST")).toMatchObject({ path: "/issues/1/dependencies/blocked_by", body: { issue_id: 9005 } });
  });
  it("404/422 beim Schreiben sind echte Fehler", async () => {
    server.use(get("/issues/2", 200, { id: 9002 }), send("post", "/issues/1/sub_issues", 422, { message: "Invalid" }), get("/issues/3", 404, { message: "Not Found" }));
    await expect(provider().addSubIssue("acme/widgets#1", "acme/widgets#2")).rejects.toMatchObject({ status: 422 });
    await expect(provider().addBlocker("acme/widgets#1", "acme/widgets#3")).rejects.toMatchObject({ status: 404 });
  });
  it("401/403 ohne Token im Text", async () => {
    server.use(get("/issues/2", 403, { message: `x ${TOKEN}` }));
    const e = (await provider().addSubIssue("acme/widgets#1", "acme/widgets#2").catch((x: unknown) => x)) as Error;
    expect(e.message).not.toContain(TOKEN);
  });
  it("ungültige externalId", async () => {
    await expect(provider().addSubIssue("acme/widgets", "acme/widgets#2")).rejects.toThrow(/externalId/);
    await expect(provider().addBlocker("acme/widgets#1", "x#0")).rejects.toThrow(/externalId/);
  });
});

describe("Typ und Status setzen", () => {
  it("setIssueType patcht type mit dem Namen aus der Liste", async () => {
    server.use(get("/issue-types", 200, types), send("patch", "/issues/4", 200));
    await provider().setIssueType("acme/widgets#4", "bug");
    expect(seen.find((s) => s.method === "PATCH")?.body).toEqual({ type: "Bug" });
  });
  it("getIssueType liest den Typ am Issue, null ohne Typ", async () => {
    server.use(get("/issues/4", 200, { number: 4, type: { name: "Bug" } }), get("/issues/5", 200, { number: 5, type: null }), get("/issues/6", 200, { number: 6 }));
    expect(await provider().getIssueType("acme/widgets#4")).toBe("Bug");
    expect(await provider().getIssueType("acme/widgets#5")).toBeNull();
    expect(await provider().getIssueType("acme/widgets#6")).toBeNull();
  });
  it("Typ-Name wird ohne Groß-/Kleinschreibung abgeglichen", async () => {
    server.use(get("/issue-types", 200, types), send("patch", "/issues/4", 200));
    await provider().setIssueType("acme/widgets#4", "TASK");
    expect(seen.find((s) => s.method === "PATCH")?.body).toEqual({ type: "Task" });
  });
  it("unbekannter Typ nennt die gültigen Namen", async () => {
    server.use(get("/issue-types", 200, types));
    await expect(provider().setIssueType("acme/widgets#4", "Epic")).rejects.toThrow(/gültig: Task, Bug/);
  });
  it("404 auf der Liste ⇒ UnsupportedError", async () => {
    server.use(get("/issue-types", 404, {}), get("/planning-statuses", 404, {}));
    await expect(provider().setIssueType("acme/widgets#4", "Bug")).rejects.toBeInstanceOf(UnsupportedError);
    await expect(provider().setNativeStatus("acme/widgets#4", "Done")).rejects.toBeInstanceOf(UnsupportedError);
  });
  it("setNativeStatus per Name und per Kategorie", async () => {
    server.use(get("/planning-statuses", 200, statuses), send("patch", "/issues/4", 200));
    await provider().setNativeStatus("acme/widgets#4", "todo");
    await provider().setNativeStatus("acme/widgets#4", "Done");
    expect(seen.filter((s) => s.method === "PATCH").map((s) => s.body)).toEqual([{ status: "Todo" }, { status: "Done" }]);
  });
  it("getNativeStatus: Objekt, String, geschlossen mit Grund, fehlendes Feld", async () => {
    server.use(get("/issues/1", 200, { number: 1, state: "open", status: { category: "backlog", id: 2, name: "Backlog" } }));
    expect(await provider().getNativeStatus("acme/widgets#1")).toEqual({ name: "Backlog", category: "backlog" });
    server.use(get("/issues/2", 200, { number: 2, state: "open", status: "In review" }));
    expect(await provider().getNativeStatus("acme/widgets#2")).toEqual({ name: "In review" });
    server.use(get("/issues/3", 200, { number: 3, state: "closed", state_reason: "not_planned" }));
    expect(await provider().getNativeStatus("acme/widgets#3")).toEqual({ name: "Not planned", category: "closed" });
    server.use(get("/issues/5", 200, { number: 5, state: "closed", state_reason: "completed" }));
    expect(await provider().getNativeStatus("acme/widgets#5")).toEqual({ name: "Done", category: "done" });
    server.use(get("/issues/4", 200, { number: 4, state: "open" }));
    expect(await provider().getNativeStatus("acme/widgets#4")).toBeUndefined();
  });
  it("422 beim Schreiben ist ein echter Fehler", async () => {
    server.use(get("/planning-statuses", 200, statuses), send("patch", "/issues/4", 422, { message: "Validation Failed" }));
    const e = await provider().setNativeStatus("acme/widgets#4", "Done").catch((x: unknown) => x);
    expect(e).not.toBeInstanceOf(UnsupportedError);
    expect(e).toMatchObject({ status: 422 });
  });
});

describe("getMilestone", () => {
  it("liefert den Titel des Meilensteins", async () => {
    server.use(get("/issues/1", 200, { id: 1, number: 1, milestone: { title: "v1.2", number: 3 } }));
    expect(await provider().getMilestone("acme/widgets#1")).toBe("v1.2");
  });
  it("ohne Meilenstein oder unbekanntes Issue: undefined", async () => {
    server.use(get("/issues/2", 200, { id: 2, number: 2, milestone: null }), get("/issues/3", 404, { message: "Not Found" }));
    expect(await provider().getMilestone("acme/widgets#2")).toBeUndefined();
    expect(await provider().getMilestone("acme/widgets#3")).toBeUndefined();
  });
});

describe("findIssueByMarker", () => {
  const search = (status: number, data: unknown) =>
    http.get("https://api.github.com/search/issues", async ({ request }) => {
      const url = new URL(request.url);
      seen.push({ method: "GET", path: `/search/issues?q=${url.searchParams.get("q")}`, body: undefined });
      return HttpResponse.json(data as object, { status });
    });
  const marker = "quine:split parent=acme/widgets#1 index=2";
  const self = { login: "Quine-Bot" };
  const whoami = (status = 200, data: unknown = self) => http.get("https://api.github.com/user", () => HttpResponse.json(data as object, { status }));
  beforeEach(() => server.use(whoami()));

  it("findet das Issue, dessen Text die Markierung enthält", async () => {
    server.use(search(200, { items: [{ number: 4, html_url: "https://github.com/acme/widgets/issues/4", body: "anderer Text", user: self }, { number: 7, html_url: "https://github.com/acme/widgets/issues/7", body: `Text\n\n<!-- ${marker} -->`, user: { login: "quine-bot" } }] }));
    expect(await provider().findIssueByMarker("acme/widgets", marker)).toEqual({ externalId: "acme/widgets#7", url: "https://github.com/acme/widgets/issues/7" });
    expect(seen[0]?.path).toContain("repo:acme/widgets is:issue in:body");
  });
  it("ein Issue mit passendem Marker, aber von einem anderen Konto, wird nie übernommen", async () => {
    server.use(search(200, { items: [{ number: 9, html_url: "https://github.com/acme/widgets/issues/9", body: `<!-- ${marker} -->`, user: { login: "mallory" } }, { number: 10, html_url: "https://github.com/acme/widgets/issues/10", body: `<!-- ${marker} -->` }] }));
    expect(await provider().findIssueByMarker("acme/widgets", marker)).toBeUndefined();
  });
  it("eigenes Konto nicht lesbar: Fehler, kein Treffer", async () => {
    server.use(whoami(401, { message: "Bad credentials" }));
    await expect(provider().findIssueByMarker("acme/widgets", marker)).rejects.toThrow();
  });
  it("ohne Treffer (auch bei einem Treffer ohne die Markierung im Text): undefined", async () => {
    server.use(search(200, { items: [{ number: 4, html_url: "https://github.com/acme/widgets/issues/4", body: "quine:split parent=acme/widgets#1 index=3" }] }));
    expect(await provider().findIssueByMarker("acme/widgets", marker)).toBeUndefined();
  });
  it("index=1 trifft nicht index=10", async () => {
    server.use(search(200, { items: [{ number: 4, html_url: "https://github.com/acme/widgets/issues/4", body: "<!-- quine:split parent=acme/widgets#1 index=20 -->" }] }));
    expect(await provider().findIssueByMarker("acme/widgets", "quine:split parent=acme/widgets#1 index=2")).toBeUndefined();
  });
  it("Fehler der API sind echte Fehler ohne Token im Text, leere Markierung wird abgelehnt", async () => {
    server.use(search(403, { message: `x ${TOKEN}` }));
    const e = (await provider().findIssueByMarker("acme/widgets", marker).catch((x: unknown) => x)) as Error;
    expect(e.message).not.toContain(TOKEN);
    await expect(provider().findIssueByMarker("acme/widgets", " ")).rejects.toThrow(/marker/);
  });
});
