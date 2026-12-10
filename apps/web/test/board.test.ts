import { tDe } from "./helpers/i18n";
import { describe, expect, it } from "vitest";
import { BOARD_ORDER, archiveLink, groupBoard, maxCardsOf } from "@/lib/board";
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

describe("groupBoard", () => {
  it("gruppiert nach Zustand in der Reihenfolge des Weges einer Aufgabe; leere Spalten entfallen", () => {
    const columns = groupBoard([task({ status: "done" }), task({ status: "planning" }), task({ status: "running" }), task({ status: "planning" })], { t: tDe });
    expect(columns.map((c) => c.status)).toEqual(["planning", "running", "done"]);
    expect(columns.map((c) => c.tasks.length)).toEqual([2, 1, 1]);
    expect(columns[0]?.label).toBe("Wird geplant");
  });

  it("Spalten, die immer sichtbar sein sollen (keep), bleiben auch leer", () => {
    const columns = groupBoard([], { t: tDe, keep: ["planning", "in-review"] });
    expect(columns.map((c) => c.status)).toEqual(["planning", "in-review"]);
    expect(columns.every((c) => c.tasks.length === 0)).toBe(true);
  });

  it("innerhalb einer Spalte: kleinere Priorität zuerst, bei Gleichstand die ältere", () => {
    const a = task({ title: "A", priority: 2 });
    const b = task({ title: "B", priority: 0 });
    const c = task({ title: "C", priority: 2, createdAt: "2026-12-06T09:00:00.000Z" });
    const column = groupBoard([a, b, c], { t: tDe })[0];
    expect(column?.tasks.map((t) => t.task.title)).toEqual(["B", "C", "A"]);
  });

  it("blockierte Aufgaben sind markiert, mit lesbarem Grund (Entscheidung 0005, Punkt 7)", () => {
    const blocked = task({ title: "wartet", status: "queued", blockedBy: [{ id: "abcdef1234567890", status: "failed" }, { id: "99999999zzzz", status: "cancelled" }] });
    const free = task({ title: "frei", status: "queued" });
    const column = groupBoard([blocked, free], { t: tDe })[0];
    const byTitle = Object.fromEntries((column?.tasks ?? []).map((t) => [t.task.title, t]));
    expect(byTitle["wartet"]).toMatchObject({ blocked: true, blockedText: "abcdef12 (Fehlgeschlagen), 99999999 (Abgebrochen)" });
    expect(byTitle["frei"]).toMatchObject({ blocked: false, blockedText: "" });
  });

  it("zeigt externe Blocker und unfertige Abhängigkeiten (Titel und Status); ab dem Start nicht mehr", () => {
    const dep = task({ title: "Teil 1", status: "in-review" });
    const done = task({ title: "Teil 0", status: "done" });
    const waiting = task({ title: "Teil 2", status: "queued", dependsOn: [dep.id, done.id], externalBlockers: ["owner/x#5"] });
    const onlyDeps = task({ title: "Teil 3", status: "queued", dependsOn: [dep.id] });
    const running = task({ title: "Teil 4", status: "running", dependsOn: [dep.id], externalBlockers: ["owner/x#5"] });
    const queued = groupBoard([dep, done, waiting, onlyDeps, running], { t: tDe }).find((c) => c.status === "queued");
    const byTitle = Object.fromEntries((queued?.tasks ?? []).map((t) => [t.task.title, t]));
    expect(byTitle["Teil 2"]).toMatchObject({
      blocked: true,
      blockedText: "Teil 1 (In Prüfung), owner/x#5 (offen)",
      externalBlockers: ["owner/x#5"],
      waitingFor: [{ id: dep.id, title: "Teil 1", status: "in-review" }],
    });
    // Wer nur auf eine laufende Abhängigkeit wartet, ist nicht „blockiert“, aber der Grund steht auf der Karte.
    expect(byTitle["Teil 3"]).toMatchObject({ blocked: false, blockedText: "Teil 1 (In Prüfung)" });
    const run = groupBoard([dep, running], { t: tDe }).find((c) => c.status === "running");
    expect(run?.tasks[0]).toMatchObject({ blocked: false, blockedText: "", externalBlockers: [] });
  });

  it("in der Spalte „Wird geplant“ steht „wartet auf …“: offene Abhängigkeiten und externe Blocker, nicht die erledigten", () => {
    const dep = task({ title: "Teil 1", status: "running" });
    const done = task({ title: "Teil 0", status: "done" });
    const dead = task({ title: "Teil 9", status: "cancelled" });
    const waiting = task({ title: "Teil 2", status: "planning", dependsOn: [dep.id, done.id], externalBlockers: ["owner/x#5"] });
    const onlyDone = task({ title: "Teil 3", status: "planning", dependsOn: [done.id] });
    const cancelledDep = task({ title: "Teil 4", status: "planning", dependsOn: [dead.id], blockedBy: [{ id: dead.id, status: "cancelled" }] });
    const planning = groupBoard([dep, done, dead, waiting, onlyDone, cancelledDep], { t: tDe }).find((c) => c.status === "planning");
    expect(planning?.label).toBe("Wird geplant");
    const byTitle = Object.fromEntries((planning?.tasks ?? []).map((t) => [t.task.title, t]));
    expect(byTitle["Teil 2"]).toMatchObject({
      blocked: true,
      blockedText: "Teil 1 (Läuft), owner/x#5 (offen)",
      externalBlockers: ["owner/x#5"],
      waitingFor: [{ id: dep.id, title: "Teil 1", status: "running" }],
    });
    expect(byTitle["Teil 3"]).toMatchObject({ blocked: false, blockedText: "", waitingFor: [] });
    expect(byTitle["Teil 4"]).toMatchObject({ blocked: true });
    expect(byTitle["Teil 4"]?.blockedText).toContain("(Abgebrochen)");
  });

  it("ein unbekannter Zustand (neuere Server-Version) bekommt eine eigene Spalte am Ende statt zu verschwinden", () => {
    const columns = groupBoard([task({ status: "done" }), task({ status: "zukunft" as never })], { t: tDe });
    expect(columns.map((c) => c.status)).toEqual(["done", "zukunft"]);
    expect(columns[1]?.label).toBe("zukunft");
  });

  it("verändert die übergebene Liste nicht; jede Aufgabe kommt genau einmal vor", () => {
    const list = BOARD_ORDER.map((status) => task({ status }));
    const copy = [...list];
    const columns = groupBoard(list, { t: tDe });
    expect(list).toEqual(copy);
    expect(columns.flatMap((c) => c.tasks).length).toBe(list.length);
    expect(columns.map((c) => c.status)).toEqual([...BOARD_ORDER]);
  });
});

describe("groupBoard: Archiv und board.maxCards", () => {
  it("archivierte Aufgaben fehlen, auch in der Anzahl", () => {
    const columns = groupBoard([task({ status: "done" }), task({ status: "done", archived: true }), task({ status: "failed", archived: true })], { t: tDe });
    expect(columns.map((c) => c.status)).toEqual(["done"]);
    expect(columns[0]).toMatchObject({ total: 1 });
  });

  it("kürzt Endzustände auf maxCards (wichtigste zuerst), total zählt alle", () => {
    const tasks = Array.from({ length: 5 }, (_, i) => task({ status: "done", title: `D${i}`, priority: 5 - i }));
    const column = groupBoard(tasks, { t: tDe, maxCards: () => 3 })[0];
    expect(column?.tasks.map((t) => t.task.title)).toEqual(["D4", "D3", "D2"]);
    expect(column?.total).toBe(5);
  });

  it("aktive Spalten werden nicht gekürzt", () => {
    const tasks = Array.from({ length: 4 }, () => task({ status: "running" }));
    const column = groupBoard(tasks, { t: tDe, maxCards: () => 1 })[0];
    expect(column).toMatchObject({ total: 4 });
    expect(column?.tasks).toHaveLength(4);
  });

  it("der Wert des Projekts der Aufgabe gilt", () => {
    const tasks = [task({ status: "done", projectId: "a" }), task({ status: "done", projectId: "a" }), task({ status: "done", projectId: "b" }), task({ status: "done", projectId: "b" })];
    const column = groupBoard(tasks, { t: tDe, maxCards: (id) => (id === "a" ? 1 : 2) })[0];
    expect(column?.tasks.map((t) => t.task.projectId).sort()).toEqual(["a", "b", "b"]);
    expect(column?.total).toBe(4);
  });

  it("ohne maxCards keine Kürzung; Blocker-Kurzbezeichnungen", () => {
    expect(groupBoard(Array.from({ length: 30 }, () => task({ status: "done" })), { t: tDe })[0]?.tasks).toHaveLength(30);
    const dep = task({ status: "failed", source: { kind: "tracker", externalId: "owner/x#80" } });
    const t = task({ status: "queued", dependsOn: [dep.id], blockedBy: [{ id: dep.id, status: "failed" }], externalBlockers: ["81"] });
    const col = groupBoard([dep, t], { t: tDe }).find((c) => c.status === "queued");
    expect(col?.tasks[0]?.blockerRefs).toEqual(["#80", "#81"]);
  });

  it("maxCardsOf: Projekt vor global vor Standard", () => {
    const view = { global: { "board.maxCards": { ui: 20, default: 10 } }, projects: { a: { "board.maxCards": 5 } } };
    expect(maxCardsOf(view)("a")).toBe(5);
    expect(maxCardsOf(view)("b")).toBe(20);
    expect(maxCardsOf({ global: { "board.maxCards": { ui: null, default: 10 } }, projects: {} })("b")).toBe(10);
    expect(maxCardsOf(undefined)("b")).toBe(10);
  });
});

describe("groupBoard: include", () => {
  it("behält Notizen und Blocker-Kürzel, auch wenn die Abhängigkeit ausgeblendet ist", () => {
    const dep = task({ status: "running", title: "Basis" });
    const waiting = task({ status: "planning", dependsOn: [dep.id] });
    const columns = groupBoard([dep, waiting], { t: tDe, include: new Set([waiting.id]) });
    const entry = columns.flatMap((c) => c.tasks).find((e) => e.task.id === waiting.id);
    expect(entry?.waitingFor.map((w) => w.id)).toEqual([dep.id]);
    expect(entry?.blockerRefs).toEqual([dep.id.slice(0, 8)]);
    expect(entry?.blockedText).toContain("Basis");
  });

  it("ausgeblendete Aufgaben erscheinen nicht und zählen nicht in total", () => {
    const a = task({ status: "done" });
    const b = task({ status: "done" });
    const c = task({ status: "running" });
    const columns = groupBoard([a, b, c], { t: tDe, include: new Set([a.id]), maxCards: () => 10 });
    expect(columns.map((x) => x.status)).toEqual(["done"]);
    expect(columns[0]?.total).toBe(1);
    expect(columns[0]?.tasks.map((e) => e.task.id)).toEqual([a.id]);
  });
});

describe("archiveLink", () => {
  it("nur bei gekürzter Spalte", () => {
    const done = Array.from({ length: 12 }, () => task({ status: "done" }));
    const cut = groupBoard(done, { t: tDe, maxCards: () => 10 }).find((c) => c.status === "done");
    expect(cut && archiveLink(cut)).toBe("/tasks?status=done");
    const full = groupBoard(done.slice(0, 10), { t: tDe, maxCards: () => 10 }).find((c) => c.status === "done");
    expect(full && archiveLink(full)).toBeUndefined();
    expect(archiveLink({ status: "planning", total: 0, tasks: [] })).toBeUndefined();
  });
});

describe("groupBoard: Pause", () => {
  const paused = { at: "2026-12-10T09:00:00.000Z", by: "ada" };
  it("markiert Karten pausierter Aufgaben mit taskPaused, andere nicht", () => {
    const [column] = groupBoard([task({ title: "P", paused }), task({ title: "N" })], { t: tDe });
    const byTitle = (title: string) => column?.tasks.find((c) => c.task.title === title);
    expect(byTitle("P")?.taskPaused).toBe(true);
    expect(byTitle("P")?.paused).toBeUndefined();
    expect(byTitle("N")?.taskPaused).toBeUndefined();
  });

  it("Projektpause und Aufgabenpause sind unabhängig", () => {
    const [column] = groupBoard([task({ title: "A", projectId: "p1", paused }), task({ title: "B", projectId: "p2" })], { t: tDe, paused: (id) => id === "p2" });
    const a = column?.tasks.find((c) => c.task.title === "A");
    const b = column?.tasks.find((c) => c.task.title === "B");
    expect([a?.taskPaused, a?.paused]).toEqual([true, undefined]);
    expect([b?.taskPaused, b?.paused]).toEqual([undefined, true]);
  });
});
