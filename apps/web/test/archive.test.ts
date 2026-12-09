import { describe, expect, it } from "vitest";
import { PAGE_SIZE, apiParams, ariaSort, archiveHref, archiveQuery, dayText, pageInfo, parseArchiveParams, resultText, sortHref } from "@/lib/archive";

import { tDe, tEn } from "./helpers/i18n";
const parse = (q: string) => parseArchiveParams(new URLSearchParams(q));

describe("URL-Parameter", () => {
  it("Standard", () => {
    expect(parse("")).toEqual({ page: 1, sort: "updatedAt", dir: "desc", archived: false });
  });
  it("liest alle Parameter", () => {
    expect(parse("status=failed&q=%2380&project=p1&from=2026-12-01&to=2026-12-31&page=3&sort=title&archived=true")).toEqual({
      status: "failed", q: "#80", project: "p1", from: "2026-12-01", to: "2026-12-31", page: 3, sort: "title", dir: "asc", archived: true,
    });
  });
  it("verwirft ungültige Werte", () => {
    expect(parse("status=running&from=morgen&to=2026-02-31&page=0&sort=x&dir=oben&q=%20")).toEqual({ page: 1, sort: "updatedAt", dir: "desc", archived: false });
    expect(parse("page=abc").page).toBe(1);
    expect(parse("page=2.5").page).toBe(1);
  });
  it("nimmt Objekte der Seite (Next searchParams)", () => {
    expect(parseArchiveParams({ status: ["done", "failed"], q: "x" })).toMatchObject({ status: "done", q: "x" });
  });
  it("baut kurze Adressen und Rundlauf", () => {
    expect(archiveHref({})).toBe("/tasks");
    expect(archiveQuery({ status: "done", page: 2 })).toBe("status=done&page=2");
    expect(archiveQuery({ page: 1 })).toBe("");
    const p = parse("status=done&q=a+b&project=p1&from=2026-12-01&page=2&sort=pr&dir=desc&archived=true");
    expect(parse(archiveQuery(p))).toEqual(p);
  });
  it("API-Parameter: alle Endzustände, 50 je Seite", () => {
    expect(apiParams(parse("page=3"))).toEqual({ status: "done,failed,cancelled,rejected", sort: "updatedAt", dir: "desc", limit: "50", offset: "100" });
    expect(apiParams(parse("status=failed&q=x&project=p&archived=true"))).toMatchObject({ status: "failed", q: "x", projectId: "p", archived: "true" });
  });
});

describe("Seiten", () => {
  it("rechnet Bereiche und Nachbarn", () => {
    expect(pageInfo(1, 120)).toEqual({ page: 1, pages: 3, from: 1, to: 50, total: 120, next: 2 });
    expect(pageInfo(2, 120)).toMatchObject({ from: 51, to: 100, prev: 1, next: 3 });
    expect(pageInfo(3, 120)).toMatchObject({ from: 101, to: 120, prev: 2 });
    expect(pageInfo(3, 120).next).toBeUndefined();
  });
  it("leer und hinter dem Ende", () => {
    expect(pageInfo(1, 0)).toEqual({ page: 1, pages: 1, from: 0, to: 0, total: 0 });
    expect(pageInfo(9, 51).page).toBe(2);
    expect(PAGE_SIZE).toBe(50);
  });
});

describe("Sortierung", () => {
  it("aria-sort", () => {
    const p = parse("");
    expect(ariaSort(p, "updatedAt")).toBe("descending");
    expect(ariaSort(p, "title")).toBe("none");
    expect(ariaSort(parse("sort=title"), "title")).toBe("ascending");
  });
  it("Klick wechselt die Richtung und springt auf Seite 1", () => {
    expect(sortHref(parse("page=4"), "title")).toBe("/tasks?sort=title&dir=asc");
    expect(sortHref(parse("sort=title"), "title")).toBe("/tasks?sort=title&dir=desc");
    expect(sortHref(parse("sort=title&status=done"), "updatedAt")).toBe("/tasks?status=done");
    expect(sortHref(parse(""), "updatedAt")).toBe("/tasks?sort=updatedAt&dir=asc");
  });
});

describe("Ergebnis", () => {
  it("Chip-Texte", () => {
    expect(resultText({ status: "done", pullRequest: { number: 1, url: "u" } }, tDe)).toBe("Gemergt");
    expect(resultText({ status: "done", pullRequest: { number: 1, url: "u" } }, tEn)).toBe("Merged");
    expect(resultText({ status: "rejected" }, tEn)).toBe("Rejected");
    expect(resultText({ status: "done" }, tDe)).toBe("Erledigt");
    expect(resultText({ status: "failed" }, tDe)).toBe("Fehlgeschlagen");
    expect(resultText({ status: "cancelled" }, tDe)).toBe("Abgebrochen");
    expect(resultText({ status: "rejected" }, tDe)).toBe("Abgelehnt");
  });
  it("Datum", () => {
    expect(dayText("2026-12-08T10:00:00.000Z")).toBe("08.12.2026");
    expect(dayText("2026-12-08T10:00:00.000Z", "de")).toBe("08.12.2026");
    expect(dayText("2026-12-08T10:00:00.000Z", "en")).toBe("12/08/2026");
  });
});
