import { describe, expect, it } from "vitest";
import { archiveHref, parseArchiveParams } from "@/lib/archive";
import { canonicalQuery, defaultViewRedirect, isCurrentView, viewHref, type SavedView } from "@/lib/saved-views";
import { parseTaskView, taskViewHref } from "@/lib/task-view-params";

const view = (over: Partial<SavedView> = {}): SavedView => ({ id: "v1", name: "Meine", scope: "board", query: {}, isDefault: false, createdAt: "2026-12-12T10:00:00Z", ...over });
const sp = (s: string) => new URLSearchParams(s);

describe("canonicalQuery", () => {
  it("Board: Whitelist, Standardwerte und ungültige Werte entfallen, page und view nie", () => {
    expect(canonicalQuery("board", sp("q=ab&filter=blocked&status=running&project=p1&sort=title&dir=asc&page=3&view=none&x=1&from=2026-01-01"))).toEqual({ q: "ab", filter: "blocked", status: "running", project: "p1", sort: "title" });
    expect(canonicalQuery("board", sp("filter=all&sort=nope&dir=desc"))).toEqual({});
  });
  it("Archiv: Whitelist, page nie, Standardsortierung entfällt, ungültiges Datum weg", () => {
    expect(canonicalQuery("archive", sp("status=done&q=x&project=p&from=2026-01-01&to=kaputt&archived=true&page=4&sort=updatedAt&dir=desc&filter=tickets"))).toEqual({ status: "done", q: "x", project: "p", from: "2026-01-01", archived: "true" });
    expect(canonicalQuery("archive", sp("sort=title&dir=asc"))).toEqual({ sort: "title", dir: "asc" });
    expect(canonicalQuery("archive", { status: ["failed", "done"], page: "2" })).toEqual({ status: "failed" });
  });
});

describe("Ansicht → Adresse und Vergleich", () => {
  it("viewHref für Board und Archiv; Rundlauf mit den Parsern", () => {
    expect(viewHref(view({ query: { q: "a b", sort: "title", dir: "desc" } }))).toBe("/board?q=a+b&sort=title&dir=desc");
    expect(viewHref(view({ scope: "archive", query: { status: "done", sort: "title" } }))).toBe("/tasks?status=done&sort=title&dir=asc");
    expect(viewHref(view())).toBe("/board");
    const params = parseArchiveParams(sp("status=done&sort=pr&dir=desc"));
    expect(archiveHref(params)).toBe("/tasks?status=done&sort=pr&dir=desc");
  });
  it("isCurrentView vergleicht kanonisch: Reihenfolge, Standardwerte und page zählen nicht", () => {
    const v = view({ query: { q: "x", filter: "tickets" } });
    expect(isCurrentView(v, sp("filter=tickets&q=x"))).toBe(true);
    expect(isCurrentView(v, sp("filter=tickets&q=x&page=2&view=none&dir=asc"))).toBe(true);
    expect(isCurrentView(v, sp("q=x"))).toBe(false);
    expect(isCurrentView(v, sp("q=x&filter=tickets&project=p1"))).toBe(false);
    expect(isCurrentView(view({ scope: "archive", query: { sort: "updatedAt", dir: "desc" } }), sp(""))).toBe(true);
    expect(isCurrentView(view({ query: { sort: "updatedAt" } }), sp(""))).toBe(false); // Board: ohne sort gilt die Priorität
    expect(isCurrentView(view({ scope: "archive", query: { status: "done" } }), { status: "done", page: "3" })).toBe(true);
  });
});

describe("Standardansicht", () => {
  const def = view({ id: "d", isDefault: true, query: { filter: "tickets", project: "p9" } });
  const other = view({ id: "o", scope: "archive", isDefault: true, query: { status: "failed" } });
  it("leitet nur ohne Filterparameter weiter", () => {
    expect(defaultViewRedirect("board", sp(""), [def])).toBe("/board?project=p9&filter=tickets");
    expect(defaultViewRedirect("board", sp("q=x"), [def])).toBeUndefined();
    expect(defaultViewRedirect("board", sp("sort=title"), [def])).toBeUndefined();
    expect(defaultViewRedirect("board", sp("page=2"), [def])).toBeUndefined();
    expect(defaultViewRedirect("board", { q: "" }, [def])).toBe("/board?project=p9&filter=tickets");
  });
  it("view=none und der Reset-Link übergehen sie", () => {
    expect(defaultViewRedirect("board", sp("view=none"), [def])).toBeUndefined();
    expect(defaultViewRedirect("board", sp("project=p1&view=none"), [def])).toBeUndefined();
  });
  it("ein reines project bleibt Projektwahl: es gilt, die Standardansicht greift, das gewählte Projekt bleibt", () => {
    expect(defaultViewRedirect("board", sp("project=p1"), [def])).toBe("/board?project=p1&filter=tickets");
  });
  it("Bereiche sind getrennt; keine Standardansicht oder eine ohne Filter führt nirgendwohin (keine Schleife)", () => {
    expect(defaultViewRedirect("archive", sp(""), [def, other])).toBe("/tasks?status=failed");
    expect(defaultViewRedirect("archive", sp(""), [def])).toBeUndefined();
    expect(defaultViewRedirect("board", sp(""), [view({ isDefault: true })])).toBeUndefined();
    expect(defaultViewRedirect("board", sp(""), [view({ isDefault: true, query: { project: "p9" } })])).toBeUndefined();
    expect(defaultViewRedirect("board", sp(""), [view({ isDefault: false, query: { q: "x" } })])).toBeUndefined();
    // das Ziel löst keine weitere Weiterleitung aus
    const target = defaultViewRedirect("board", sp(""), [def]) as string;
    expect(defaultViewRedirect("board", sp(target.split("?")[1] ?? ""), [def])).toBeUndefined();
  });
});

describe("task-view-params", () => {
  const runs = ["r1", "r2"];
  it("übernimmt Lauf und Abschnitt", () => {
    expect(parseTaskView(sp("run=r2&section=plan"), runs)).toEqual({ run: "r2", section: "plan" });
    expect(parseTaskView({ run: ["r1", "r2"], section: "review" }, runs)).toEqual({ run: "r1", section: "review" });
  });
  it("verwirft einen fremden Lauf und einen unbekannten Abschnitt", () => {
    expect(parseTaskView(sp("run=fremd&section=nope"), runs)).toEqual({});
    expect(parseTaskView(sp("run=r1&section=nope"), runs)).toEqual({ run: "r1" });
    expect(parseTaskView(sp("run=&section="), runs)).toEqual({});
    expect(parseTaskView(sp("run=r1"), [])).toEqual({});
  });
  it("taskViewHref: fehlende Teile entfallen; Rundlauf", () => {
    expect(taskViewHref("t1", {})).toBe("/tasks/t1");
    expect(taskViewHref("t1", { run: "r1", section: "log" })).toBe("/tasks/t1?run=r1&section=log");
    expect(parseTaskView(sp(taskViewHref("t1", { run: "r2", section: "review" }).split("?")[1] ?? ""), runs)).toEqual({ run: "r2", section: "review" });
  });
});
