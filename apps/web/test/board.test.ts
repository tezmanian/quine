import { describe, expect, it } from "vitest";
import { BOARD_ORDER, groupBoard } from "@/lib/board";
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
    const columns = groupBoard([task({ status: "done" }), task({ status: "planning" }), task({ status: "running" }), task({ status: "planning" })]);
    expect(columns.map((c) => c.status)).toEqual(["planning", "running", "done"]);
    expect(columns.map((c) => c.tasks.length)).toEqual([2, 1, 1]);
    expect(columns[0]?.label).toBe("Wird geplant");
  });

  it("Spalten, die immer sichtbar sein sollen (keep), bleiben auch leer", () => {
    const columns = groupBoard([], { keep: ["planning", "in-review"] });
    expect(columns.map((c) => c.status)).toEqual(["planning", "in-review"]);
    expect(columns.every((c) => c.tasks.length === 0)).toBe(true);
  });

  it("innerhalb einer Spalte: kleinere Priorität zuerst, bei Gleichstand die ältere", () => {
    const a = task({ title: "A", priority: 2 });
    const b = task({ title: "B", priority: 0 });
    const c = task({ title: "C", priority: 2, createdAt: "2026-12-06T09:00:00.000Z" });
    const column = groupBoard([a, b, c])[0];
    expect(column?.tasks.map((t) => t.task.title)).toEqual(["B", "C", "A"]);
  });

  it("blockierte Aufgaben sind markiert, mit lesbarem Grund (Entscheidung 0005, Punkt 7)", () => {
    const blocked = task({ title: "wartet", status: "queued", blockedBy: [{ id: "abcdef1234567890", status: "failed" }, { id: "99999999zzzz", status: "cancelled" }] });
    const free = task({ title: "frei", status: "queued" });
    const column = groupBoard([blocked, free])[0];
    const byTitle = Object.fromEntries((column?.tasks ?? []).map((t) => [t.task.title, t]));
    expect(byTitle["wartet"]).toMatchObject({ blocked: true, blockedText: "abcdef12 (Fehlgeschlagen), 99999999 (Abgebrochen)" });
    expect(byTitle["frei"]).toMatchObject({ blocked: false, blockedText: "" });
  });

  it("ein unbekannter Zustand (neuere Server-Version) bekommt eine eigene Spalte am Ende statt zu verschwinden", () => {
    const columns = groupBoard([task({ status: "done" }), task({ status: "zukunft" as never })]);
    expect(columns.map((c) => c.status)).toEqual(["done", "zukunft"]);
    expect(columns[1]?.label).toBe("zukunft");
  });

  it("verändert die übergebene Liste nicht; jede Aufgabe kommt genau einmal vor", () => {
    const list = BOARD_ORDER.map((status) => task({ status }));
    const copy = [...list];
    const columns = groupBoard(list);
    expect(list).toEqual(copy);
    expect(columns.flatMap((c) => c.tasks).length).toBe(list.length);
    expect(columns.map((c) => c.status)).toEqual([...BOARD_ORDER]);
  });
});
