import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GitLabIssuesProvider, TrackerError, UnsupportedError } from "../src/index.js";

// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["glpat", "geheimes", "ext", "token", "456"].join("-");
const BASE = "https://gitlab.test";
const P = `${BASE}/api/v4/projects/acme%2Fwidgets`;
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

const rec = (fn: () => Response) => async ({ request }: { request: Request }) => {
  const text = await request.clone().text();
  seen.push({ method: request.method, path: new URL(request.url).pathname.replace("/api/v4/projects/acme%2Fwidgets", ""), body: text === "" ? undefined : JSON.parse(text) });
  return fn();
};
const provider = () => new GitLabIssuesProvider({ secrets: async (n) => (n === "GITLAB_TOKEN" ? TOKEN : undefined), log: quiet, baseUrl: BASE });
const ok = (data: unknown, status = 200) => () => HttpResponse.json(data as object, { status });
const fail = (status: number, message = "Fehler") => () => HttpResponse.json({ message }, { status });
const issue = (over: Record<string, unknown> = {}) => ({ iid: 5, web_url: `${BASE}/acme/widgets/-/issues/5`, title: "T", description: "Text", labels: [], updated_at: "2026-12-01T10:00:00Z", state: "opened", issue_type: "issue", ...over });

describe("capabilities", () => {
  it("Issues an: Anlegen, Blocker und Typen; kein Status, keine Sub-Issues", async () => {
    server.use(http.get(P, rec(ok({ issues_enabled: true, issues_access_level: "enabled" }))));
    expect(await provider().capabilities("acme/widgets")).toEqual({ createIssue: true, subIssues: false, blockers: true, issueTypes: true, nativeStatus: false });
  });
  it("Issues aus: alles false", async () => {
    const none = { createIssue: false, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false };
    server.use(http.get(P, rec(ok({ issues_enabled: false }))));
    expect(await provider().capabilities("acme/widgets")).toEqual(none);
    server.use(http.get(P, rec(ok({ issues_access_level: "disabled" }))));
    expect(await provider().capabilities("acme/widgets")).toEqual(none);
  });
  it.each([401, 403, 404])("HTTP %i wird als Fehler weitergereicht, ohne Token", async (status) => {
    server.use(http.get(P, rec(fail(status))));
    const error = await provider().capabilities("acme/widgets").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as TrackerError).status).toBe(status);
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

describe("createIssue", () => {
  it("Labels (quine:* nur vorschlag), Meilenstein nach Titel, Typ", async () => {
    server.use(
      http.get(`${P}/milestones`, rec(ok([{ id: 77, iid: 2, title: "v1" }]))),
      http.post(`${P}/issues`, rec(ok({ iid: 9, web_url: `${BASE}/acme/widgets/-/issues/9` }, 201))),
    );
    const res = await provider().createIssue("acme/widgets", { title: " Neu ", body: "Text", labels: ["bug", "quine:vorschlag", "quine:plan", "bug", ""], milestone: "v1", type: "Task" });
    expect(res).toEqual({ externalId: "acme/widgets#9", url: `${BASE}/acme/widgets/-/issues/9` });
    expect(seen.at(-1)?.body).toEqual({ title: "Neu", description: "Text", labels: "bug,quine:vorschlag", milestone_id: 77, issue_type: "task" });
  });
  it("Meilenstein nach iid; unbekannter nennt die aktiven", async () => {
    server.use(http.get(`${P}/milestones`, rec(ok([{ id: 77, iid: 2, title: "v1" }]))), http.post(`${P}/issues`, rec(ok({ iid: 9, web_url: `${BASE}/x` }, 201))));
    await provider().createIssue("acme/widgets", { title: "A", body: "", milestone: "2" });
    expect((seen.at(-1)?.body as { milestone_id: number }).milestone_id).toBe(77);
    await expect(provider().createIssue("acme/widgets", { title: "A", body: "", milestone: "v9" })).rejects.toThrow(/v9.*v1/);
  });
  it("Eingaben: leerer Titel, Komma im Label, unbekannter Typ; nichts wird gesendet", async () => {
    const p = provider();
    await expect(p.createIssue("acme/widgets", { title: " ", body: "" })).rejects.toThrow(TrackerError);
    await expect(p.createIssue("acme/widgets", { title: "A", body: "", labels: ["a,b"] })).rejects.toThrow(/Komma/);
    await expect(p.createIssue("acme/widgets", { title: "A", body: "", type: "epic" })).rejects.toThrow(/issue, task|gültig/);
    expect(seen).toHaveLength(0);
  });
  it("422 ist ein Fehler ohne Token", async () => {
    server.use(http.post(`${P}/issues`, rec(fail(422, "Titel ungültig"))));
    const error = await provider().createIssue("acme/widgets", { title: "A", body: "" }).catch((e: unknown) => e);
    expect((error as TrackerError).status).toBe(422);
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

describe("addBlocker", () => {
  const links = `${P}/issues/5/links`;
  it("Issue-Link is_blocked_by, auch aus anderem Projekt", async () => {
    server.use(http.post(links, rec(ok({ link_type: "is_blocked_by" }, 201))));
    await provider().addBlocker("acme/widgets#5", "acme/other#3");
    expect(seen).toEqual([{ method: "POST", path: "/issues/5/links", body: { target_project_id: "acme/other", target_issue_iid: 3, link_type: "is_blocked_by" } }]);
  });
  it("409 (Link vorhanden) ist kein Fehler", async () => {
    server.use(http.post(links, rec(fail(409))));
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen).toHaveLength(1);
  });
  it.each([403, 404, 405])("HTTP %i: Rückfall auf die Zeile im Text", async (status) => {
    server.use(
      http.post(links, rec(fail(status))),
      http.get(`${P}/issues/3`, rec(ok(issue({ iid: 3 })))),
      http.get(`${P}/issues/5`, rec(ok(issue({ description: "Text\n" })))),
      http.put(`${P}/issues/5`, rec(ok(issue()))),
    );
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen.at(-1)).toEqual({ method: "PUT", path: "/issues/5", body: { description: "Text\n\nBlocked by: #3" } });
  });
  it("Free legt nur relates_to an: Rückfall; Antwort „Premium nötig“ (400) ebenso", async () => {
    server.use(
      http.post(links, rec(ok({ link_type: "relates_to" }, 201))),
      http.get(`${P}/issues/3`, rec(ok(issue({ iid: 3 })))),
      http.get(`${P}/issues/5`, rec(ok(issue({ description: null })))),
      http.put(`${P}/issues/5`, rec(ok(issue()))),
    );
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen.at(-1)?.body).toEqual({ description: "Blocked by: #3" });
    seen.length = 0;
    server.use(http.post(links, rec(fail(400, "link_type is available in Premium tier only"))));
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen.at(-1)?.method).toBe("PUT");
  });
  it("keine doppelte Zeile; anderes Projekt, Selbstbezug und fehlender Blocker sind Fehler", async () => {
    server.use(http.post(links, rec(fail(404))), http.get(`${P}/issues/3`, rec(ok(issue({ iid: 3 })))), http.get(`${P}/issues/5`, rec(ok(issue({ description: "Blocked by: #3" })))));
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen.some((s) => s.method === "PUT")).toBe(false);
    await expect(provider().addBlocker("acme/widgets#5", "acme/other#3")).rejects.toThrow(/desselben Projekts/);
    await expect(provider().addBlocker("acme/widgets#5", "acme/widgets#5")).rejects.toThrow(TrackerError);
    server.use(http.get(`${P}/issues/4`, rec(fail(404))));
    await expect(provider().addBlocker("acme/widgets#5", "acme/widgets#4")).rejects.toThrow(/404/);
    expect(seen.some((s) => s.method === "PUT")).toBe(false);
  });
  it("401 wird nicht als fehlende Link-API gewertet", async () => {
    server.use(http.post(links, rec(fail(401))));
    await expect(provider().addBlocker("acme/widgets#5", "acme/widgets#3")).rejects.toMatchObject({ status: 401 });
  });
});

describe("Issue-Typen und Meilenstein", () => {
  it("listIssueTypes ist fest, ohne Anfrage", async () => {
    expect((await provider().listIssueTypes("acme/widgets")).map((t) => t.name)).toEqual(["incident", "issue", "task"]);
    expect(seen).toHaveLength(0);
  });
  it("setIssueType: Name ohne Beachtung der Schreibweise, unbekannt ⇒ Fehler mit Liste", async () => {
    server.use(http.put(`${P}/issues/5`, rec(ok(issue()))));
    await provider().setIssueType("acme/widgets#5", "Incident");
    expect(seen).toEqual([{ method: "PUT", path: "/issues/5", body: { issue_type: "incident" } }]);
    await expect(provider().setIssueType("acme/widgets#5", "epic")).rejects.toThrow(/incident, issue, task/);
  });
  it("getIssueType: Feld oder null", async () => {
    server.use(http.get(`${P}/issues/5`, rec(ok(issue({ issue_type: "task" })))), http.get(`${P}/issues/6`, rec(ok(issue({ issue_type: undefined })))));
    expect(await provider().getIssueType("acme/widgets#5")).toBe("task");
    expect(await provider().getIssueType("acme/widgets#6")).toBeNull();
  });
  it("getMilestone: Titel, keiner, unbekanntes Issue", async () => {
    server.use(
      http.get(`${P}/issues/5`, rec(ok(issue({ milestone: { title: "v1" } })))),
      http.get(`${P}/issues/6`, rec(ok(issue({ milestone: null })))),
      http.get(`${P}/issues/7`, rec(fail(404))),
      http.get(`${P}/issues/8`, rec(fail(403))),
    );
    expect(await provider().getMilestone("acme/widgets#5")).toBe("v1");
    expect(await provider().getMilestone("acme/widgets#6")).toBeUndefined();
    expect(await provider().getMilestone("acme/widgets#7")).toBeUndefined();
    await expect(provider().getMilestone("acme/widgets#8")).rejects.toMatchObject({ status: 403 });
  });
});

describe("Erkennung der Zusatzmethoden", () => {
  it("nur vorhandene Methoden; UnsupportedError ist ein TrackerError mit dem Namen, den der Server erkennt", () => {
    const p = provider() as unknown as Record<string, unknown>;
    for (const name of ["capabilities", "createIssue", "addBlocker", "listIssueTypes", "setIssueType", "getIssueType", "getMilestone"]) expect(typeof p[name]).toBe("function");
    for (const name of ["addSubIssue", "listNativeStatuses", "getNativeStatus", "setNativeStatus"]) expect(p[name]).toBeUndefined();
    const e = new UnsupportedError("x", 404);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.name).toBe("UnsupportedError");
  });
});
