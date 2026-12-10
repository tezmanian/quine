import { describe, expect, it } from "vitest";
import { TASK_STATUSES } from "@quine/core";
import { pageInfo, ariaSort } from "@/lib/archive";
import { PAGE_SIZE, STATUS_GROUPS, parseProjectTaskParams, projectApiParams, projectSortHref, projectTaskQuery, projectTasksHref, shortTitle } from "@/lib/project-tasks";

const parse = (q: string) => parseProjectTaskParams(new URLSearchParams(q));

describe("parseProjectTaskParams", () => {
  it("Standard", () => {
    expect(parse("")).toEqual({ page: 1, sort: "updatedAt", dir: "desc" });
  });
  it("übernimmt gültige Werte", () => {
    expect(parse("status=running&q=%20Login%20&priority=1&sort=priority&page=3")).toEqual({ status: "running", q: "Login", priority: 1, page: 3, sort: "priority", dir: "asc" });
  });
  it("verwirft ungültige Werte", () => {
    expect(parse("status=archived&priority=hoch&sort=project&dir=quer&page=-2")).toEqual({ page: 1, sort: "updatedAt", dir: "desc" });
    expect(parse("priority=1.5&page=x").priority).toBeUndefined();
  });
  it("liest auch Next-searchParams (Arrays: erster Wert)", () => {
    expect(parseProjectTaskParams({ status: ["done", "open"], q: "x" })).toMatchObject({ status: "done", q: "x" });
  });
});

describe("Query und Adresse", () => {
  it("lässt Standardwerte weg", () => {
    expect(projectTaskQuery({})).toBe("");
    expect(projectTaskQuery({ sort: "updatedAt", dir: "desc", page: 1 })).toBe("");
    expect(projectTaskQuery({ status: "open", q: "a b", priority: 0, sort: "title", dir: "asc", page: 2 })).toBe("status=open&q=a+b&priority=0&sort=title&dir=asc&page=2");
  });
  it("Adresse mit Anker", () => {
    expect(projectTasksHref("p1", {})).toBe("/projects/p1#aufgaben");
    expect(projectTasksHref("p1", { q: "x" })).toBe("/projects/p1?q=x#aufgaben");
  });
});

describe("projectApiParams", () => {
  it("Standard: alles außer archiviert, Seite 1", () => {
    expect(projectApiParams("p1", parse(""))).toEqual({ projectId: "p1", archived: "false", sort: "updatedAt", dir: "desc", limit: "25", offset: "0" });
  });
  it("Statusgruppe wird zur Liste, archivierte sind dann eingeschlossen", () => {
    const api = projectApiParams("p1", parse("status=open&q=x&priority=2&page=3"));
    expect(api.status).toBe("new,triage,waiting-for-info,planning,awaiting-approval,approved,queued");
    expect(api).not.toHaveProperty("archived");
    expect(api).toMatchObject({ q: "x", priority: "2", offset: String(2 * PAGE_SIZE) });
    expect(projectApiParams("p1", parse("status=cancelled")).status).toBe("cancelled,failed,rejected");
  });
  it("Gruppen decken jeden Zustand genau einmal ab", () => {
    const all = Object.values(STATUS_GROUPS).flat();
    expect([...all].sort()).toEqual([...TASK_STATUSES].sort());
  });
});

describe("Sortierung und Seiten", () => {
  it("aria-sort", () => {
    const p = parse("sort=title&dir=desc");
    expect(ariaSort(p, "title")).toBe("descending");
    expect(ariaSort(p, "priority")).toBe("none");
    expect(ariaSort(parse(""), "updatedAt")).toBe("descending");
  });
  it("Spaltenkopf: erster Klick Standardrichtung, zweiter kehrt um, Seite zurück", () => {
    expect(projectSortHref("p1", parse("q=x&page=4"), "title")).toBe("/projects/p1?q=x&sort=title&dir=asc#aufgaben");
    expect(projectSortHref("p1", parse("sort=title&dir=asc"), "title")).toBe("/projects/p1?sort=title&dir=desc#aufgaben");
    expect(projectSortHref("p1", parse("sort=title"), "updatedAt")).toBe("/projects/p1#aufgaben");
    expect(projectSortHref("p1", parse(""), "updatedAt")).toBe("/projects/p1?sort=updatedAt&dir=asc#aufgaben");
  });
  it("Seitenrechnung bei 25", () => {
    expect(pageInfo(1, 66, PAGE_SIZE)).toMatchObject({ pages: 3, from: 1, to: 25, next: 2 });
    expect(pageInfo(3, 66, PAGE_SIZE)).toMatchObject({ from: 51, to: 66, prev: 2 });
    expect(pageInfo(9, 66, PAGE_SIZE).page).toBe(3);
  });
});

describe("shortTitle", () => {
  it("lässt kurze Titel unverändert", () => expect(shortTitle("Login reparieren")).toBe("Login reparieren"));
  it("nimmt die erste nichtleere Zeile und fasst Leerraum zusammen", () => expect(shortTitle("\n  Erste   Zeile \nZweite")).toBe("Erste Zeile"));
  it("kürzt lange Titel mit Ellipse auf höchstens max Zeichen", () => {
    const out = shortTitle("x".repeat(300), 20);
    expect([...out]).toHaveLength(20);
    expect(out.endsWith("…")).toBe(true);
  });
});
