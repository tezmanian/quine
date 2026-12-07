import { describe, expect, it } from "vitest";
import type { Task } from "@quine/plugin-sdk";
import { cycleComment, dependencyState, findCycle, mapBlockers, mergeDependsOn, priorityFromLabels, shortRef, waitComment, waitItems, waitKey } from "../src/dependencies.js";

const task = (id: string, over: Partial<Task> = {}): Task => ({
  id,
  projectId: "p",
  title: id,
  body: "",
  source: { kind: "tracker", externalId: `a/b#${id}` },
  status: "queued",
  priority: 1,
  dependsOn: [],
  createdAt: "2026-12-07T10:00:00.000Z",
  updatedAt: "2026-12-07T10:00:00.000Z",
  ...over,
});

describe("priorityFromLabels", () => {
  it("ohne Label 1, gültig nur quine-prio:0..3, bei mehreren die kleinste Zahl", () => {
    expect(priorityFromLabels([])).toBe(1);
    expect(priorityFromLabels(["bug"])).toBe(1);
    expect(priorityFromLabels(["quine-prio:0"])).toBe(0);
    expect(priorityFromLabels(["quine-prio:3"])).toBe(3);
    expect(priorityFromLabels(["quine-prio:2", "quine-prio:3"])).toBe(2);
    expect(priorityFromLabels(["quine-prio:4", "quine-prio:x", "quine-prio:"])).toBe(1);
  });
});

describe("mapBlockers", () => {
  const all = [task("1"), task("2"), task("3", { source: { kind: "chat" } })];
  it("Blocker mit Quine-Aufgabe → dependsOn; sonst offen → extern, geschlossen → erfüllt; sich selbst und Duplikate ignorieren", () => {
    const mapped = mapBlockers(all[0] as Task, [
      { externalId: "a/b#2", closed: false },
      { externalId: "a/b#2", closed: true },
      { externalId: "a/b#1", closed: false },
      { externalId: "x/y#9", closed: false },
      { externalId: "x/y#8", closed: true },
      { externalId: "x/y#9", closed: false },
    ], all);
    expect(mapped).toEqual({ deps: ["2"], external: ["x/y#9"] });
  });
  it("Aufgaben ohne Tracker-Quelle zählen nicht", () => {
    expect(mapBlockers(all[0] as Task, [{ externalId: "a/b#3", closed: false }], all)).toEqual({ deps: [], external: ["a/b#3"] });
  });
});

describe("mergeDependsOn", () => {
  it("ersetzt die Einträge aus dem Ticket, behält die anderen, ohne Duplikate und ohne die Aufgabe selbst", () => {
    expect(mergeDependsOn("s", ["m", "t1"], ["t1"], ["t2", "t2", "s"])).toEqual({ dependsOn: ["m", "t2"], ticketDeps: ["t2"] });
  });
  it("ein von Hand gesetzter Eintrag bleibt „von Hand“", () => {
    expect(mergeDependsOn("s", ["m"], [], ["m", "t"])).toEqual({ dependsOn: ["m", "t"], ticketDeps: ["t"] });
  });
  it("Blocker entfernt → alles aus dem Ticket weg", () => {
    expect(mergeDependsOn("s", ["t1", "t2"], ["t1", "t2"], [])).toEqual({ dependsOn: [], ticketDeps: [] });
  });
});

describe("findCycle", () => {
  const g = [task("a", { dependsOn: ["b"] }), task("b"), task("c", { dependsOn: ["a"] })];
  it("erkennt direkte und längere Kreise", () => {
    expect(findCycle(g, "b", ["a"])).toEqual(["b", "a", "b"]);
    expect(findCycle(g, "b", ["c"])).toBeDefined();
    expect(findCycle(g, "b", ["b"])).toBeDefined();
  });
  it("kein Kreis → undefined; ein bestehender Kreis ohne die Aufgabe hält die Suche nicht auf", () => {
    expect(findCycle(g, "d", ["c"])).toBeUndefined();
    const loop = [task("x", { dependsOn: ["y"] }), task("y", { dependsOn: ["x"] })];
    expect(findCycle(loop, "d", ["x"])).toBeUndefined();
  });
  it("die alte Liste der Aufgabe wird durch die neue ersetzt", () => {
    expect(findCycle([task("a", { dependsOn: ["b"] }), task("b", { dependsOn: ["a"] })], "a", [])).toBeUndefined();
  });
});

describe("Texte", () => {
  it("shortRef kürzt Nummern im selben Repo", () => {
    expect(shortRef("a/b#31", "a/b#7")).toBe("#31");
    expect(shortRef("o/x#5", "a/b#7")).toBe("o/x#5");
    expect(shortRef("a/b#31", undefined)).toBe("a/b#31");
  });
  it("Warte-Kommentar mit Zuständen, sortiert; done-Abhängigkeiten fehlen; abgebrochene und fehlgeschlagene werden genannt", () => {
    const self = task("self", { source: { kind: "tracker", externalId: "a/b#1" } });
    const items = waitItems(self, [task("31", { source: { kind: "tracker", externalId: "a/b#31" } }), task("9", { status: "done" }), task("40", { status: "cancelled", source: { kind: "tracker", externalId: "a/b#40" } }), task("41", { status: "failed", source: { kind: "tracker", externalId: "a/b#41" } })], ["owner/x#5"]);
    expect(waitComment(items)).toBe("Wartet auf #31 (noch nicht gemergt), #40 (abgebrochen), #41 (fehlgeschlagen), owner/x#5 (offen).");
    expect(waitKey("self", items)).toBe("waiting:self:#31 (noch nicht gemergt),#40 (abgebrochen),#41 (fehlgeschlagen),owner/x#5 (offen)");
    expect(dependencyState("in-review")).toBe("noch nicht gemergt");
  });
  it("Texte aus Tickets werden entschärft", () => {
    expect(waitComment([{ ref: "o/@evil#1", state: "offen" }])).not.toContain("@evil");
    expect(cycleComment(["o/@evil#1", "<!-- x -->"])).not.toMatch(/<!--|@evil/);
  });
});
