import { tDe } from "./helpers/i18n";
import { describe, expect, it } from "vitest";
import { groupBoard } from "@/lib/board";
import { boardHref, filterTasks, needsYou, parseBoardQuery, resetHref } from "@/lib/board-filter";
import type { TaskView } from "@/lib/types";

let n = 0;
const task = (over: Partial<TaskView> = {}): TaskView => ({
  id: `t${++n}`.padEnd(12, "0"),
  projectId: "p1",
  title: `Aufgabe ${n}`,
  body: "",
  source: { kind: "chat" },
  status: "planning",
  priority: 1,
  dependsOn: [],
  createdAt: `2026-12-06T10:00:${String(n).padStart(2, "0")}.000Z`,
  updatedAt: "2026-12-06T10:00:00.000Z",
  blockedBy: [],
  ...over,
});
const ticket = (id: string, over: Partial<TaskView> = {}) => task({ source: { kind: "tracker", externalId: `acme/x#${id}` }, ...over });
const titles = (list: TaskView[]) => list.map((t) => t.title);

describe("filterTasks: Suche", () => {
  const a = ticket("84", { title: "Login reparieren", status: "in-review", pullRequest: { number: 12, url: "u" } });
  const b = task({ title: "Dunkelmodus" });
  const all = [a, b];
  it("Titel ohne Beachtung der Groß-/Kleinschreibung", () => expect(titles(filterTasks(all, { q: "LOGIN" }))).toEqual(["Login reparieren"]));
  it("Ticketnummer mit und ohne #", () => {
    expect(filterTasks(all, { q: "#84" })).toEqual([a]);
    expect(filterTasks(all, { q: "84" })).toEqual([a]);
  });
  it("PR-Nummer mit PR #, # und ohne", () => {
    expect(filterTasks(all, { q: "PR #12" })).toEqual([a]);
    expect(filterTasks(all, { q: "pr12" })).toEqual([a]);
    expect(filterTasks(all, { q: "#12" })).toEqual([a]);
    expect(filterTasks(all, { q: "PR #84" })).toEqual([]);
  });
  it("leere Suche zeigt alles; ohne Treffer nichts", () => {
    expect(filterTasks(all, { q: "  " })).toHaveLength(2);
    expect(filterTasks(all, { q: "zzz" })).toHaveLength(0);
  });
});

describe("filterTasks: Filter, Projekt, Spalte", () => {
  it("Aus Tickets", () => {
    const t = ticket("5");
    expect(filterTasks([t, task()], { filter: "tickets" })).toEqual([t]);
  });
  it("Blockiert", () => {
    const dead = task({ status: "cancelled" });
    const blocked = task({ title: "wartet", dependsOn: [dead.id], blockedBy: [{ id: dead.id, status: "cancelled" }] } as Partial<TaskView>);
    expect(filterTasks([dead, blocked, task()], { filter: "blocked" })).toEqual([blocked]);
  });
  it("Projekt und Spalte", () => {
    const x = task({ projectId: "p2", status: "running" });
    const y = task({ status: "running" });
    expect(filterTasks([x, y], { projectId: "p2" })).toEqual([x]);
    expect(filterTasks([x, task()], { status: "running" })).toEqual([x]);
  });
});

describe("Parameter und Links", () => {
  it("unbekannter Filter heißt alle", () => {
    expect(parseBoardQuery(new URLSearchParams("filter=x&q=%20ab ")).filter).toBe("all");
    expect(parseBoardQuery(new URLSearchParams("filter=blocked&q=ab")).q).toBe("ab");
  });
  it("Zurücksetzen behält das Projekt", () => {
    expect(resetHref({ projectId: "p1" })).toBe("/board?project=p1");
    expect(resetHref({})).toBe("/board");
    expect(boardHref({ projectId: "p1", q: "a b", filter: "blocked", status: "running" })).toBe("/board?project=p1&q=a+b&filter=blocked&status=running");
  });
});

describe("needsYou", () => {
  it("leer, wenn nichts anliegt; archivierte zählen nicht", () => {
    expect(needsYou(tDe, [task(), task({ status: "in-review", archived: true })])).toEqual([]);
  });
  it("Singular führt direkt zur Aufgabe, Plural zur Spalte", () => {
    const one = task({ status: "awaiting-approval" });
    expect(needsYou(tDe, [one])).toEqual([{ key: "plans", text: "1 Plan wartet auf Freigabe", href: `/tasks/${one.id}` }]);
    const list = needsYou(tDe, [task({ status: "awaiting-approval" }), task({ status: "awaiting-approval" }), task({ status: "in-review" }), task({ status: "in-review" })], "p1");
    expect(list.map((e) => e.text)).toEqual(["2 Pläne warten auf Freigabe", "2 Pull Requests zu prüfen"]);
    expect(list[0]?.href).toBe("/board?project=p1&status=awaiting-approval");
  });
  it("gilt nur für das gewählte Projekt", () => {
    expect(needsYou(tDe, [task({ status: "in-review", projectId: "p2" })], "p1")).toEqual([]);
  });
});

describe("filterTasks zusammen mit groupBoard(include)", () => {
  it("Aus Tickets und Suche behalten die Notiz der Karte", () => {
    const dep = task({ title: "Basis", status: "running" });
    const waiting = ticket("7", { title: "Folge", dependsOn: [dep.id] });
    const all = [dep, waiting];
    for (const query of [{ filter: "tickets" as const }, { q: "#7" }]) {
      const shown = filterTasks(all, query);
      const entries = groupBoard(all, { t: tDe, include: new Set(shown.map((t) => t.id)) }).flatMap((c) => c.tasks);
      expect(entries.map((e) => e.task.id)).toEqual([waiting.id]);
      expect(entries[0]?.waitingFor.map((w) => w.id)).toEqual([dep.id]);
    }
  });
});

describe("filterTasks: Filter „paused“", () => {
  const paused = { at: "2026-12-10T09:00:00.000Z", by: "ada" };
  const a = task({ title: "Alpha", projectId: "p1", status: "planning", paused });
  const b = task({ title: "Beta", projectId: "p2", status: "planning", paused });
  const c = task({ title: "Gamma", projectId: "p1", status: "running", paused });
  const d = task({ title: "Delta", projectId: "p1", status: "planning" });
  const all = [a, b, c, d];
  it("zeigt nur pausierte Aufgaben", () => expect(titles(filterTasks(all, { filter: "paused" }))).toEqual(["Alpha", "Beta", "Gamma"]));
  it("kombiniert mit Projekt, Spalte und Suche", () => {
    expect(titles(filterTasks(all, { filter: "paused", projectId: "p1" }))).toEqual(["Alpha", "Gamma"]);
    expect(titles(filterTasks(all, { filter: "paused", status: "planning" }))).toEqual(["Alpha", "Beta"]);
    expect(titles(filterTasks(all, { filter: "paused", projectId: "p1", status: "planning", q: "alp" }))).toEqual(["Alpha"]);
    expect(titles(filterTasks(all, { filter: "paused", q: "delta" }))).toEqual([]);
  });
  it("Parameter-Roundtrip", () => {
    const href = boardHref({ filter: "paused", q: "alp" });
    expect(href).toBe("/board?q=alp&filter=paused");
    expect(parseBoardQuery(new URLSearchParams(href.slice(href.indexOf("?") + 1)))).toMatchObject({ filter: "paused", q: "alp" });
  });
});
