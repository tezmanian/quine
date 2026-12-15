import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog, type AuditEntry } from "../src/audit-log.js";
import { CapabilityCache, auditedTrackerExtensions, hasTrackerMethod, trackerExtensions } from "../src/tracker-extensions.js";
import { GiteaIssuesProvider } from "../../../plugins/tracker-gitea-issues/src/index.js";
import { GitLabIssuesProvider } from "../../../plugins/tracker-gitlab-issues/src/index.js";
import { FOLLOW_UP_LABEL } from "../src/review-follow-ups.js";
import { tempDir } from "./helpers.js";

const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
// Beispiel-Token nur zur Laufzeit zusammensetzen (Secret-Scan).
const TOKEN = ["wiring", "token", "xyz"].join("_");

interface Req {
  method: string;
  url: string;
  body?: string;
}
function fakeFetch(routes: (req: Req) => { status: number; body: unknown }, seen: Req[]): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req: Req = { method: init?.method ?? "GET", url: String(input), ...(typeof init?.body === "string" ? { body: init.body } : {}) };
    seen.push(req);
    const r = routes(req);
    return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function audited(provider: unknown, pluginId: string, allowedLabels?: string[]) {
  const dir = tempDir();
  const audit = new AuditLog({ dataDir: dir, log: silent, now: () => new Date("2026-12-14T10:00:00.000Z") });
  const tracker = auditedTrackerExtensions(provider, { audit, projectId: "p1", actor: { kind: "user", id: "u1", name: "Ada" }, pluginId, cache: new CapabilityCache(), ...(allowedLabels ? { allowedLabels } : {}) });
  const entries = async (): Promise<AuditEntry[]> => {
    await audit.record({ actor: { kind: "system", id: "system", name: "system" }, action: "sync", target: { type: "x", id: "" }, result: "ok" });
    const d = join(dir, "audit");
    return readdirSync(d).flatMap((f) => readFileSync(join(d, f), "utf8").trim().split("\n").map((l) => JSON.parse(l) as AuditEntry)).filter((e) => e.action !== "sync");
  };
  return { tracker, entries };
}

describe("Tracker-Plugins Gitea/GitLab am Server-Erkennungscode", () => {
  it("Gitea: nur vorhandene Methoden werden erkannt; fehlende Fähigkeiten sind unsupported", async () => {
    const seen: Req[] = [];
    const p = new GiteaIssuesProvider({ secrets: async () => TOKEN, log: silent, baseUrl: "https://git.test", fetch: fakeFetch(() => ({ status: 200, body: { has_issues: true } }), seen) });
    expect(Object.keys(trackerExtensions(p) ?? {}).sort()).toEqual(["addBlocker", "capabilities", "createIssue", "getMilestone"]);
    expect(hasTrackerMethod(p, "setIssueType")).toBe(false);
    const { tracker, entries } = audited(p, "tracker-gitea-issues");
    expect(await tracker.capabilities("acme/widgets")).toEqual({ createIssue: true, subIssues: false, blockers: true, issueTypes: false, nativeStatus: false });
    expect((await tracker.setIssueType("acme/widgets", "acme/widgets#1", "Bug")).status).toBe("unsupported");
    expect((await tracker.addSubIssue("acme/widgets", "acme/widgets#1", "acme/widgets#2")).status).toBe("unsupported");
    expect(await entries()).toEqual([]);
    expect(seen.every((r) => r.method === "GET")).toBe(true);
  });

  it("Gitea: addBlocker läuft über den Audit-Wrapper und schreibt einen Eintrag ohne Token", async () => {
    const seen: Req[] = [];
    const p = new GiteaIssuesProvider({
      secrets: async () => TOKEN,
      log: silent,
      baseUrl: "https://git.test",
      fetch: fakeFetch((r) => (r.method === "GET" ? { status: 200, body: { has_issues: true } } : { status: 201, body: {} }), seen),
    });
    const { tracker, entries } = audited(p, "tracker-gitea-issues");
    expect((await tracker.addBlocker("acme/widgets", "acme/widgets#5", "acme/widgets#3")).status).toBe("ok");
    expect(seen.some((r) => r.method === "POST" && r.url.endsWith("/issues/5/dependencies"))).toBe(true);
    const list = await entries();
    expect(list.map((e) => e.action)).toEqual(["ticket.blocker"]);
    expect(JSON.stringify(list)).not.toContain(TOKEN);
  });

  it("GitLab: Methoden erkannt (inkl. Issue-Typen, ohne Status/Sub-Issues); getIssueType über den Wrapper", async () => {
    const seen: Req[] = [];
    const p = new GitLabIssuesProvider({
      secrets: async () => TOKEN,
      log: silent,
      baseUrl: "https://gitlab.test",
      fetch: fakeFetch((r) => (r.url.includes("/issues/4") ? { status: 200, body: { iid: 4, issue_type: "incident" } } : { status: 200, body: { issues_enabled: true, issues_access_level: "enabled" } }), seen),
    });
    expect(Object.keys(trackerExtensions(p) ?? {}).sort()).toEqual(["addBlocker", "capabilities", "createIssue", "getIssueType", "getMilestone", "listIssueTypes", "setIssueType"]);
    expect(hasTrackerMethod(p, "setNativeStatus")).toBe(false);
    const { tracker } = audited(p, "tracker-gitlab-issues");
    expect(await tracker.capabilities("acme/widgets")).toMatchObject({ createIssue: true, issueTypes: true, subIssues: false, nativeStatus: false });
    expect(await tracker.listIssueTypes("acme/widgets")).toEqual({ status: "ok", value: [{ name: "incident" }, { name: "issue" }, { name: "task" }] });
    expect(await tracker.getIssueType("acme/widgets", "acme/widgets#4")).toEqual({ status: "ok", value: "incident" });
    expect((await tracker.setNativeStatus("acme/widgets", "acme/widgets#4", "done")).status).toBe("unsupported");
  });

  it("Folge-Tickets: quine:vorschlag kommt über den Audit-Wrapper bis zum echten GitLab-Plugin durch, quine:plan entfernt schon der Server", async () => {
    const seen: Req[] = [];
    const p = new GitLabIssuesProvider({
      secrets: async () => TOKEN,
      log: silent,
      baseUrl: "https://gitlab.test",
      fetch: fakeFetch((r) => (r.method === "POST" ? { status: 201, body: { iid: 9, web_url: "https://gitlab.test/acme/widgets/-/issues/9" } } : { status: 200, body: { issues_enabled: true, issues_access_level: "enabled" } }), seen),
    });
    const reached: string[][] = [];
    const real = p.createIssue.bind(p);
    p.createIssue = async (project, input) => {
      reached.push([...(input.labels ?? [])]);
      return real(project, input);
    };
    const { tracker } = audited(p, "tracker-gitlab-issues", [FOLLOW_UP_LABEL]);
    const r = await tracker.createIssue("acme/widgets", { title: "Folge", body: "Text", labels: ["bug", FOLLOW_UP_LABEL, "quine:plan"] });
    expect(r.status).toBe("ok");
    expect(reached).toEqual([["bug", FOLLOW_UP_LABEL]]);
    const post = seen.find((q) => q.method === "POST" && q.url.endsWith("/issues"));
    expect(JSON.parse(post?.body ?? "{}")["labels"]).toBe(`bug,${FOLLOW_UP_LABEL}`);
  });

  it("Folge-Tickets: dasselbe für Gitea – quine:vorschlag wird angelegt bzw. gefunden und mitgeschickt, quine:plan nie", async () => {
    const seen: Req[] = [];
    const labels = [{ id: 1, name: "bug" }, { id: 2, name: FOLLOW_UP_LABEL }];
    const p = new GiteaIssuesProvider({
      secrets: async () => TOKEN,
      log: silent,
      baseUrl: "https://git.test",
      fetch: fakeFetch((r) => {
        if (r.method === "GET" && r.url.includes("/labels")) return { status: 200, body: labels };
        if (r.method === "POST" && r.url.endsWith("/issues")) return { status: 201, body: { number: 9, html_url: "https://git.test/acme/widgets/issues/9" } };
        if (r.method === "POST" && r.url.endsWith("/labels")) return { status: 201, body: { id: 3, name: "neu" } };
        return { status: 200, body: { has_issues: true } };
      }, seen),
    });
    const reached: string[][] = [];
    const real = p.createIssue.bind(p);
    p.createIssue = async (project, input) => {
      reached.push([...(input.labels ?? [])]);
      return real(project, input);
    };
    const { tracker } = audited(p, "tracker-gitea-issues", [FOLLOW_UP_LABEL]);
    const r = await tracker.createIssue("acme/widgets", { title: "Folge", body: "Text", labels: ["bug", FOLLOW_UP_LABEL, "quine:plan"] });
    expect(r.status).toBe("ok");
    expect(reached).toEqual([["bug", FOLLOW_UP_LABEL]]);
    const post = seen.find((q) => q.method === "POST" && q.url.endsWith("/issues"));
    expect(JSON.parse(post?.body ?? "{}")["labels"]).toEqual([1, 2]);
    expect(seen.some((q) => (q.body ?? "").includes("quine:plan"))).toBe(false);
  });
});
