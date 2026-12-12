// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NAV_ITEMS } from "@/lib/nav";
import { GROUP_LIMIT, MAX_PALETTE_TASKS, SHORTCUTS, actionEntry, buildEntries, createSequencer, ignoreShortcut, isPaletteKey, searchEntries, slimTasks, type PaletteTask } from "@/lib/palette";
import type { TaskView } from "@/lib/types";
import { tDe } from "./helpers/i18n";

const task = (id: string, title: string, externalId: string | undefined, at: string): TaskView =>
  ({ id, projectId: "p1", title, status: "queued", updatedAt: at, source: externalId ? { kind: "tracker", externalId } : { kind: "chat" } }) as unknown as TaskView;

const tasks: PaletteTask[] = [
  { id: "t1", title: "Login reparieren", ticket: "#12", projectName: "Web", status: "queued" },
  { id: "t2", title: "Archiv sortieren", ticket: "#123", projectName: "Web", status: "done" },
  { id: "t3", title: "Chat ohne Ticket", projectName: "Api", status: "planning" },
];
const entries = buildEntries({ t: tDe, pages: NAV_ITEMS, projects: [{ id: "p1", name: "Web" }, { id: "p2", name: "Api" }], tasks });
const labels = (q: string, kind?: string) => searchEntries(entries, q).filter((g) => !kind || g.kind === kind).flatMap((g) => g.entries.map((e) => e.label));

describe("Eintragsliste", () => {
  it("enthält Seiten, Projekte und Aufgaben mit Ticket-Nummer", () => {
    expect(entries.filter((e) => e.kind === "page")).toHaveLength(NAV_ITEMS.length);
    expect(entries.filter((e) => e.kind === "project").map((e) => e.href)).toEqual(["/board?project=p1", "/board?project=p2"]);
    const t1 = entries.find((e) => e.id === "task:t1");
    expect(t1).toMatchObject({ href: "/tasks/t1", ticket: "12" });
    expect(t1?.hint).toContain("#12");
  });

  it("slimTasks: neueste zuerst, begrenzt, nur schlanke Felder", () => {
    const many = Array.from({ length: MAX_PALETTE_TASKS + 20 }, (_, i) => task(`t${i}`, `Aufgabe ${i}`, i % 2 ? `${i}` : undefined, `2026-01-01T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`));
    const slim = slimTasks(many, [{ id: "p1", name: "Web" }]);
    expect(slim).toHaveLength(MAX_PALETTE_TASKS);
    expect(slim[0]?.id).toBe(`t${MAX_PALETTE_TASKS + 19}`);
    expect(Object.keys(slim[1] ?? {}).sort()).toEqual(["id", "projectName", "status", "ticket", "title"].filter((k) => k in (slim[1] ?? {})).sort());
    expect(slim[0]?.projectName).toBe("Web");
    expect(slimTasks(many, [], 3)).toHaveLength(3);
  });
});

describe("Suche", () => {
  it("Teilstring, Groß-/Kleinschreibung egal", () => {
    expect(labels("LOGIN")).toEqual(["Login reparieren"]);
    expect(labels("archiv", "task")).toEqual(["Archiv sortieren"]);
    expect(labels("archiv", "page")).toEqual(["Archiv"]);
  });

  it("#12 und 12 treffen die Ticket-Nummer genau, #1 als Anfang", () => {
    expect(labels("#12", "task")).toEqual(["Login reparieren", "Archiv sortieren"]);
    expect(labels("12", "task")[0]).toBe("Login reparieren");
    expect(labels("#123", "task")).toEqual(["Archiv sortieren"]);
    expect(labels("999")).toEqual([]);
  });

  it("Gruppen in fester Reihenfolge, nur nichtleere, Aktionen zuerst", () => {
    const all = [actionEntry({ id: "x", label: "Plan freigeben" }), ...entries];
    expect(searchEntries(all, "").map((g) => g.kind)).toEqual(["action", "task", "project", "page"]);
    expect(searchEntries(all, "plan").map((g) => g.kind)).toEqual(["action"]);
  });

  it("begrenzt je Gruppe", () => {
    const many = buildEntries({ t: tDe, pages: [], projects: [], tasks: Array.from({ length: 30 }, (_, i) => ({ id: `x${i}`, title: `Fix ${i}`, projectName: "", status: "done" })) });
    expect(searchEntries(many, "fix")[0]?.entries).toHaveLength(GROUP_LIMIT);
    expect(searchEntries(many, "fix", 3)[0]?.entries).toHaveLength(3);
  });

  it("Treffer am Anfang vor Treffern in der Mitte", () => {
    const e = buildEntries({ t: tDe, pages: [], projects: [], tasks: [{ id: "a", title: "Der Test", projectName: "", status: "x" }, { id: "b", title: "Test zuerst", projectName: "", status: "x" }] });
    expect(searchEntries(e, "test")[0]?.entries.map((x) => x.label)).toEqual(["Test zuerst", "Der Test"]);
  });
});

describe("Kürzel-Automat", () => {
  it("g b und g a", () => {
    const s = createSequencer();
    expect(s.feed("g", 0)).toEqual({ type: "pending" });
    expect(s.feed("b", 100)).toEqual({ type: "match", id: "go-board" });
    expect(s.feed("g", 200)).toEqual({ type: "pending" });
    expect(s.feed("a", 300)).toEqual({ type: "match", id: "go-archive" });
  });

  it("Einzeltasten treffen sofort", () => {
    const s = createSequencer();
    for (const [key, id] of [["/", "search"], ["?", "help"], ["l", "log"], ["[", "prev-run"], ["]", "next-run"]] as const) expect(s.feed(key, 0)).toEqual({ type: "match", id });
  });

  it("Zeitlimit verwirft die Folge", () => {
    const s = createSequencer();
    s.feed("g", 0);
    expect(s.feed("b", 1500)).toEqual({ type: "none" });
  });

  it("eine andere Taste bricht ab und zählt selbst als Anfang", () => {
    const s = createSequencer();
    s.feed("g", 0);
    expect(s.feed("x", 100)).toEqual({ type: "none" });
    expect(s.feed("b", 200)).toEqual({ type: "none" });
    s.feed("g", 300);
    expect(s.feed("l", 400)).toEqual({ type: "match", id: "log" });
    s.feed("g", 500);
    expect(s.feed("g", 600)).toEqual({ type: "pending" });
    expect(s.feed("b", 700)).toEqual({ type: "match", id: "go-board" });
  });

  it("reset verwirft eine angefangene Folge", () => {
    const s = createSequencer();
    s.feed("g", 0);
    s.reset();
    expect(s.feed("b", 10)).toEqual({ type: "none" });
  });

  it("Tabelle: jede Kürzel-Beschreibung gibt es in de und en", () => {
    for (const lang of ["de", "en"]) {
      const json = JSON.parse(readFileSync(join(import.meta.dirname, `../src/messages/${lang}/palette.json`), "utf8")) as { palette: { shortcuts: Record<string, string> } };
      for (const sc of SHORTCUTS) expect(json.palette.shortcuts[sc.labelKey.split(".").pop() as string], `${lang} ${sc.id}`).toBeTruthy();
    }
  });
});

describe("ignoreShortcut", () => {
  const el = (tag: string, attrs: Record<string, string> = {}) => {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
    return e;
  };
  it("Felder und bearbeitbare Bereiche", () => {
    for (const target of [el("input"), el("textarea"), el("select"), el("div", { contenteditable: "true" }), el("div", { contenteditable: "" })]) expect(ignoreShortcut({ key: "l", target })).toBe(true);
    expect(ignoreShortcut({ key: "l", target: el("div", { contenteditable: "false" }) })).toBe(false);
    expect(ignoreShortcut({ key: "l", target: el("button") })).toBe(false);
    expect(ignoreShortcut({ key: "l", target: document.body })).toBe(false);
  });
  it("Modifikatoren, Dialog, IME, schon behandelt", () => {
    expect(ignoreShortcut({ key: "l", ctrlKey: true })).toBe(true);
    expect(ignoreShortcut({ key: "l", metaKey: true })).toBe(true);
    expect(ignoreShortcut({ key: "l", altKey: true })).toBe(true);
    expect(ignoreShortcut({ key: "l" }, true)).toBe(true);
    expect(ignoreShortcut({ key: "l", isComposing: true })).toBe(true);
    expect(ignoreShortcut({ key: "l", defaultPrevented: true })).toBe(true);
    expect(ignoreShortcut({ key: "?" })).toBe(false);
  });
  it("Strg/Cmd+K", () => {
    expect(isPaletteKey({ key: "k", ctrlKey: true })).toBe(true);
    expect(isPaletteKey({ key: "K", metaKey: true })).toBe(true);
    expect(isPaletteKey({ key: "k" })).toBe(false);
    expect(isPaletteKey({ key: "k", ctrlKey: true, altKey: true })).toBe(false);
  });
});
