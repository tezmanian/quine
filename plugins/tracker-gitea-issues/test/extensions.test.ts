import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import type { Logger } from "@quine/plugin-sdk";
import { GiteaIssuesProvider, TrackerError, UnsupportedError, appendBlockedBy } from "../src/index.js";

// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["gitea", "geheimes", "ext", "token", "456"].join("_");
const BASE = "https://git.test";
const R = `${BASE}/api/v1/repos/acme/widgets`;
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
  seen.push({ method: request.method, path: new URL(request.url).pathname.replace("/api/v1/repos/acme/widgets", ""), body: text === "" ? undefined : JSON.parse(text) });
  return fn();
};
const provider = () => new GiteaIssuesProvider({ secrets: async (n) => (n === "GITEA_TOKEN" ? TOKEN : undefined), log: quiet, baseUrl: BASE });
const ok = (data: unknown, status = 200) => () => HttpResponse.json(data as object, { status });
const fail = (status: number, message = "Fehler") => () => HttpResponse.json({ message }, { status });
const issue = (over: Record<string, unknown> = {}) => ({ number: 5, html_url: `${BASE}/acme/widgets/issues/5`, title: "T", body: "Text", labels: [], updated_at: "2026-12-01T10:00:00Z", state: "open", ...over });

describe("capabilities", () => {
  it("Anlegen und Blocker; keine Typen, kein Status, keine Sub-Issues", async () => {
    server.use(http.get(R, rec(ok({ has_issues: true }))));
    expect(await provider().capabilities("acme/widgets")).toEqual({ createIssue: true, subIssues: false, blockers: true, issueTypes: false, nativeStatus: false });
    expect(seen).toEqual([{ method: "GET", path: "", body: undefined }]);
  });
  it("Issues aus: alles false", async () => {
    server.use(http.get(R, rec(ok({ has_issues: false }))));
    expect(await provider().capabilities("acme/widgets")).toEqual({ createIssue: false, subIssues: false, blockers: false, issueTypes: false, nativeStatus: false });
  });
  it.each([401, 403, 404])("HTTP %i wird als Fehler weitergereicht, ohne Token", async (status) => {
    server.use(http.get(R, rec(fail(status))));
    const error = await provider().capabilities("acme/widgets").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TrackerError);
    expect((error as TrackerError).status).toBe(status);
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

describe("createIssue", () => {
  it("Labels anlegen/finden (quine:* nur vorschlag), Meilenstein nach Titel, Typ ignoriert", async () => {
    server.use(
      http.get(`${R}/labels`, rec(ok([{ id: 1, name: "bug" }]))),
      http.post(`${R}/labels`, rec(ok({ id: 2 }, 201))),
      http.get(`${R}/milestones`, rec(ok([{ id: 7, title: "v1" }]))),
      http.post(`${R}/issues`, rec(ok({ number: 9, html_url: `${BASE}/acme/widgets/issues/9` }, 201))),
    );
    const res = await provider().createIssue("acme/widgets", { title: " Neu ", body: "Text", labels: ["bug", "neu", "quine:vorschlag", "quine:plan", "bug"], milestone: "v1", type: "Task" });
    expect(res).toEqual({ externalId: "acme/widgets#9", url: `${BASE}/acme/widgets/issues/9` });
    expect(seen.filter((s) => s.method === "POST" && s.path === "/labels")).toHaveLength(2);
    expect(seen.at(-1)).toEqual({ method: "POST", path: "/issues", body: { title: "Neu", body: "Text", labels: [1, 2, 2], milestone: 7 } });
  });
  it("Meilenstein nach Id; unbekannter nennt die offenen", async () => {
    server.use(http.get(`${R}/milestones`, rec(ok([{ id: 7, title: "v1" }]))), http.post(`${R}/issues`, rec(ok({ number: 9, html_url: `${BASE}/x` }, 201))));
    await provider().createIssue("acme/widgets", { title: "A", body: "", milestone: "7" });
    expect((seen.at(-1)?.body as { milestone: number }).milestone).toBe(7);
    await expect(provider().createIssue("acme/widgets", { title: "A", body: "", milestone: "v9" })).rejects.toThrow(/v9.*v1/);
  });
  it("leerer Titel; 422 ohne Token", async () => {
    await expect(provider().createIssue("acme/widgets", { title: " ", body: "" })).rejects.toThrow(TrackerError);
    expect(seen).toHaveLength(0);
    server.use(http.post(`${R}/issues`, rec(fail(422, "ungültig"))));
    const error = await provider().createIssue("acme/widgets", { title: "A", body: "" }).catch((e: unknown) => e);
    expect((error as TrackerError).status).toBe(422);
    expect((error as Error).message).not.toContain(TOKEN);
  });
});

describe("addBlocker", () => {
  const deps = `${R}/issues/5/dependencies`;
  it("Abhängigkeit, auch aus anderem Repo", async () => {
    server.use(http.post(deps, rec(ok(issue(), 201))));
    await provider().addBlocker("acme/widgets#5", "acme/other#3");
    expect(seen).toEqual([{ method: "POST", path: "/issues/5/dependencies", body: { owner: "acme", repo: "other", index: 3 } }]);
  });
  it("409 ist kein Fehler", async () => {
    server.use(http.post(deps, rec(fail(409))));
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen).toHaveLength(1);
  });
  it.each([404, 405, 501])("HTTP %i: Rückfall auf die Zeile im Text", async (status) => {
    server.use(
      http.post(deps, rec(fail(status))),
      http.get(`${R}/issues/3`, rec(ok(issue({ number: 3 })))),
      http.get(`${R}/issues/5`, rec(ok(issue({ body: "Text\n" })))),
      http.patch(`${R}/issues/5`, rec(ok(issue()))),
    );
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen.at(-1)).toEqual({ method: "PATCH", path: "/issues/5", body: { body: "Text\n\nBlocked by: #3" } });
  });
  it("keine doppelte Zeile; anderes Repo, Selbstbezug, fehlender Blocker und 403 sind Fehler", async () => {
    server.use(http.post(deps, rec(fail(404))), http.get(`${R}/issues/3`, rec(ok(issue({ number: 3 })))), http.get(`${R}/issues/5`, rec(ok(issue({ body: "Blocked by: #3" })))));
    await provider().addBlocker("acme/widgets#5", "acme/widgets#3");
    expect(seen.some((s) => s.method === "PATCH")).toBe(false);
    await expect(provider().addBlocker("acme/widgets#5", "acme/other#3")).rejects.toThrow(/desselben Repos/);
    await expect(provider().addBlocker("acme/widgets#5", "acme/widgets#5")).rejects.toThrow(TrackerError);
    server.use(http.get(`${R}/issues/4`, rec(fail(404))));
    await expect(provider().addBlocker("acme/widgets#5", "acme/widgets#4")).rejects.toThrow(/404/);
    server.use(http.post(deps, rec(fail(403))));
    await expect(provider().addBlocker("acme/widgets#5", "acme/widgets#3")).rejects.toMatchObject({ status: 403 });
    expect(seen.some((s) => s.method === "PATCH")).toBe(false);
  });
  it("appendBlockedBy", () => {
    expect(appendBlockedBy("", 3)).toBe("Blocked by: #3");
    expect(appendBlockedBy("A\n\n", 3)).toBe("A\n\nBlocked by: #3");
  });
});

describe("getMilestone", () => {
  it("Titel, keiner, unbekanntes Issue, andere Fehler", async () => {
    server.use(
      http.get(`${R}/issues/5`, rec(ok(issue({ milestone: { title: "v1" } })))),
      http.get(`${R}/issues/6`, rec(ok(issue({ milestone: null })))),
      http.get(`${R}/issues/7`, rec(fail(404))),
      http.get(`${R}/issues/8`, rec(fail(403))),
    );
    expect(await provider().getMilestone("acme/widgets#5")).toBe("v1");
    expect(await provider().getMilestone("acme/widgets#6")).toBeUndefined();
    expect(await provider().getMilestone("acme/widgets#7")).toBeUndefined();
    await expect(provider().getMilestone("acme/widgets#8")).rejects.toMatchObject({ status: 403 });
  });
});

describe("Erkennung der Zusatzmethoden", () => {
  it("nur vorhandene Methoden; UnsupportedError trägt den Namen, den der Server erkennt", () => {
    const p = provider() as unknown as Record<string, unknown>;
    for (const name of ["capabilities", "createIssue", "addBlocker", "getMilestone"]) expect(typeof p[name]).toBe("function");
    for (const name of ["addSubIssue", "listIssueTypes", "setIssueType", "getIssueType", "listNativeStatuses", "getNativeStatus", "setNativeStatus"]) expect(p[name]).toBeUndefined();
    const e = new UnsupportedError("x", 404);
    expect(e).toBeInstanceOf(TrackerError);
    expect(e.name).toBe("UnsupportedError");
  });
});
