import { describe, expect, it } from "vitest";
import type { Task } from "@quine/plugin-sdk";
import { filterTasks, filterViews, pageTasks, sortViews, taskListQuery, ticketOf } from "../src/task-query.js";
import type { TaskView } from "../src/views.js";
import { setup } from "./helpers.js";

const parse = (q: Record<string, string>) => taskListQuery.parse(q);

function task(id: string, over: Partial<Task> = {}): Task {
  return { id, projectId: "p1", title: `Aufgabe ${id}`, body: "", source: { kind: "api" }, status: "done", priority: 2, dependsOn: [], createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T10:00:00.000Z", ...over };
}
const view = (id: string, over: Partial<TaskView> = {}): TaskView => ({ ...task(id), blockedBy: [], externalBlockers: [], archived: false, ...over }) as TaskView;

describe("filterTasks", () => {
  const list = [
    task("a", { title: "Login reparieren", source: { kind: "tracker", externalId: "owner/repo#80" } }),
    task("b", { title: "Suche bauen", status: "failed", projectId: "p2", updatedAt: "2026-12-03T23:59:59.000Z" }),
    task("c", { title: "Export", source: { kind: "tracker", externalId: "#123" }, updatedAt: "2026-12-04T00:00:00.000Z" }),
  ];
  const ids = (q: Record<string, string>) => filterTasks(list, parse(q)).map((t) => t.id);

  it("Zustand und Projekt", () => {
    expect(ids({ status: "failed" })).toEqual(["b"]);
    expect(ids({ projectId: "p2" })).toEqual(["b"]);
    expect(ids({})).toEqual(["a", "b", "c"]);
  });
  it("Priorität: ein Wert oder Liste, Sortierung", () => {
    const prio = [task("x", { priority: 0 }), task("y", { priority: 1 }), task("z", { priority: 2 })];
    const pick = (q: Record<string, string>) => filterTasks(prio, parse(q)).map((t) => t.id);
    expect(pick({ priority: "1" })).toEqual(["y"]);
    expect(pick({ priority: "0,2" })).toEqual(["x", "z"]);
    expect(() => parse({ priority: "hoch" })).toThrow();
    expect(() => parse({ priority: "-1" })).toThrow();
    const views = [view("y", { priority: 1 }), view("z", { priority: 2 }), view("x", { priority: 0 })];
    expect(sortViews(views, parse({ sort: "priority" })).map((v) => v.id)).toEqual(["x", "y", "z"]);
    expect(sortViews(views, parse({ sort: "priority", dir: "desc" })).map((v) => v.id)).toEqual(["z", "y", "x"]);
  });
  it("Titel ohne Groß-/Kleinschreibung, Ticketnummer", () => {
    expect(ids({ q: "LOGIN" })).toEqual(["a"]);
    expect(ids({ q: "#80" })).toEqual(["a"]);
    expect(ids({ q: "123" })).toEqual(["c"]);
    expect(ids({ q: "#12" })).toEqual([]);
  });
  it("Zeitraum: to schließt den ganzen Tag ein", () => {
    expect(ids({ from: "2026-12-02", to: "2026-12-03" })).toEqual(["b"]);
    expect(ids({ from: "2026-12-04" })).toEqual(["c"]);
    expect(ids({ to: "2026-12-01" })).toEqual(["a"]);
  });
  it("lehnt ungültige Werte ab", () => {
    expect(() => parse({ from: "morgen" })).toThrow();
    expect(() => parse({ from: "2026-13-45" })).toThrow();
    expect(() => parse({ limit: "0" })).toThrow();
    expect(() => parse({ limit: "201" })).toThrow();
    expect(() => parse({ offset: "-1" })).toThrow();
    expect(() => parse({ status: "kaputt" })).toThrow();
  });
  it("ticketOf", () => {
    expect(ticketOf(list[0] as Task)).toBe("80");
    expect(ticketOf(list[1] as Task)).toBeUndefined();
    expect(ticketOf(task("x", { source: { kind: "chat", externalId: "5" } }))).toBeUndefined();
  });
});

describe("filterViews, sortViews, pageTasks", () => {
  const views = [
    view("a", { archived: true, pullRequest: { number: 12, url: "u" }, updatedAt: "2026-12-01T00:00:00.000Z" }),
    view("b", { updatedAt: "2026-12-03T00:00:00.000Z", title: "Zebra" }),
    view("c", { archived: true, updatedAt: "2026-12-02T00:00:00.000Z", pullRequest: { number: 7, url: "u" } }),
  ];
  it("archived und PR-Suche", () => {
    expect(filterViews(views, parse({ archived: "true" })).map((v) => v.id)).toEqual(["a", "c"]);
    expect(filterViews(views, parse({ archived: "false" })).map((v) => v.id)).toEqual(["b"]);
    expect(filterViews(views, parse({ q: "PR #12" })).map((v) => v.id)).toEqual(["a"]);
    expect(filterViews(views, parse({ q: "pr 7", archived: "true" })).map((v) => v.id)).toEqual(["c"]);
  });
  it("Standard: neueste zuerst; Spalten sortierbar", () => {
    expect(sortViews(views, {}).map((v) => v.id)).toEqual(["b", "c", "a"]);
    expect(sortViews(views, { sort: "updatedAt", dir: "asc" }).map((v) => v.id)).toEqual(["a", "c", "b"]);
    expect(sortViews(views, { sort: "title", dir: "desc" }).map((v) => v.id)).toEqual(["b", "c", "a"]);
    expect(sortViews(views, { sort: "pr", dir: "desc" }).map((v) => v.id)).toEqual(["a", "c", "b"]);
  });
  it("Seiten mit total vor dem Zuschnitt", () => {
    expect(pageTasks(views, { limit: 2, offset: 0 })).toMatchObject({ total: 3, items: [{ id: "a" }, { id: "b" }] });
    expect(pageTasks(views, { limit: 2, offset: 2 })).toMatchObject({ total: 3, items: [{ id: "c" }] });
    expect(pageTasks(views, { offset: 5 })).toEqual({ items: [], total: 3 });
  });
});

describe("GET /api/tasks mit Filtern und Seiten", () => {
  it("ohne Parameter ein Array, mit limit/offset { items, total }", async () => {
    const h = await setup();
    const p = await h.project();
    for (let i = 0; i < 5; i++) {
      const t = await h.task(p.id, { title: `Fertig ${i}` });
      await h.quine.storage.tasks.update(t.id, { status: "done", updatedAt: `2026-12-0${i + 1}T10:00:00.000Z` });
    }
    await h.task(p.id, { title: "Offen" });
    const all = (await h.api<unknown[]>("GET", "/api/tasks")).json;
    expect(Array.isArray(all)).toBe(true);
    expect(all).toHaveLength(6);

    const page = (await h.api<{ items: { title: string }[]; total: number }>("GET", "/api/tasks?status=done&limit=2&offset=0")).json;
    expect(page.total).toBe(5);
    expect(page.items.map((t) => t.title)).toEqual(["Fertig 4", "Fertig 3"]);
    const next = (await h.api<{ items: { title: string }[]; total: number }>("GET", "/api/tasks?status=done&limit=2&offset=4")).json;
    expect(next.items.map((t) => t.title)).toEqual(["Fertig 0"]);

    const search = (await h.api<{ items: { title: string }[]; total: number }>("GET", "/api/tasks?q=fertig 2&limit=10")).json;
    expect(search).toMatchObject({ total: 1, items: [{ title: "Fertig 2" }] });
    const range = (await h.api<{ total: number }>("GET", "/api/tasks?status=done&from=2026-12-02&to=2026-12-03&limit=10")).json;
    expect(range.total).toBe(2);
    const asc = (await h.api<{ items: { title: string }[] }>("GET", "/api/tasks?status=done&limit=1&sort=title&dir=asc")).json;
    expect(asc.items[0]?.title).toBe("Fertig 0");
    expect((await h.api("GET", "/api/tasks?limit=0")).status).toBe(400);
    expect((await h.api("GET", "/api/tasks?from=gestern")).status).toBe(400);
  });
});

describe("status als Liste", () => {
  it("mehrere Zustände durch Komma", () => {
    const list = [task("a"), task("b", { status: "failed" }), task("c", { status: "running" })];
    expect(filterTasks(list, parse({ status: "done,failed" })).map((t) => t.id)).toEqual(["a", "b"]);
    expect(() => parse({ status: "done,kaputt" })).toThrow();
    expect(() => parse({ status: "" })).toThrow();
  });
});
