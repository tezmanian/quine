import { describe, expect, it } from "vitest";
import type { Task } from "@quine/plugin-sdk";
import { canIgnore, cycleComment, dependencyEndedComment, dependencyRef, isDependencySatisfied, dependencyState, findCycle, mapBlockers, mergeDependsOn, planWaitComment, priorityFromLabels, replanComment, replanTrigger, shortRef, stalePlanReason, waitComment, waitItems, waitKey } from "../src/dependencies.js";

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
    expect(priorityFromLabels([])).toBe(2);
    expect(priorityFromLabels(["bug"])).toBe(2);
    expect(priorityFromLabels(["quine-prio:0"])).toBe(0);
    expect(priorityFromLabels(["quine-prio:3"])).toBe(3);
    expect(priorityFromLabels(["quine-prio:2", "quine-prio:3"])).toBe(2);
    expect(priorityFromLabels(["quine-prio:4", "quine-prio:x", "quine-prio:"])).toBe(2);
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
    expect(mapped).toEqual({ deps: ["2"], external: ["x/y#9"], completed: [] });
  });
  it("Aufgaben ohne Tracker-Quelle zählen nicht", () => {
    expect(mapBlockers(all[0] as Task, [{ externalId: "a/b#3", closed: false }], all)).toEqual({ deps: [], external: ["a/b#3"], completed: [] });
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

describe("stalePlanReason", () => {
  const PLAN_AT = "2026-12-07T12:00:00.000Z";
  const done = (id: string, updatedAt: string) => task(id, { status: "done", updatedAt });

  it("Abhängigkeit done und erst nach dem Plan erledigt → veraltet", () => {
    const dep = done("1", "2026-12-07T12:00:00.001Z");
    expect(stalePlanReason({ dependencies: [dep], planFinishedAt: PLAN_AT, planExternal: [], openExternal: [] })).toEqual({ dependencies: [dep], external: [] });
  });

  it("schon vor oder genau beim Plan erledigt, noch nicht done oder abgebrochen → nicht veraltet", () => {
    const deps = [done("1", "2026-12-07T11:59:59.999Z"), done("2", PLAN_AT), task("3", { status: "in-review", updatedAt: "2026-12-07T13:00:00.000Z" }), task("4", { status: "cancelled", updatedAt: "2026-12-07T13:00:00.000Z" })];
    expect(stalePlanReason({ dependencies: deps, planFinishedAt: PLAN_AT, planExternal: [], openExternal: [] })).toBeUndefined();
  });

  it("nur die später erledigten werden genannt", () => {
    const early = done("1", "2026-12-07T11:00:00.000Z");
    const late = done("2", "2026-12-07T13:00:00.000Z");
    expect(stalePlanReason({ dependencies: [early, late], planFinishedAt: PLAN_AT, planExternal: [], openExternal: [] })?.dependencies).toEqual([late]);
  });

  it("externer Blocker: stand beim Plan offen und ist jetzt nicht mehr offen → veraltet; noch offen oder nie offen → nicht", () => {
    expect(stalePlanReason({ dependencies: [], planFinishedAt: PLAN_AT, planExternal: ["o/l#9", "o/l#8"], openExternal: ["o/l#8"] })).toEqual({ dependencies: [], external: ["o/l#9"] });
    expect(stalePlanReason({ dependencies: [], planFinishedAt: PLAN_AT, planExternal: ["o/l#9"], openExternal: ["o/l#9", "o/l#7"] })).toBeUndefined();
    expect(stalePlanReason({ dependencies: [], planFinishedAt: PLAN_AT, planExternal: [], openExternal: [] })).toBeUndefined();
  });

  it("ohne (gültigen) Zeitpunkt des Plans gibt es keinen Grund", () => {
    const dep = done("1", "2026-12-08T00:00:00.000Z");
    expect(stalePlanReason({ dependencies: [dep], planFinishedAt: undefined, planExternal: ["o/l#9"], openExternal: [] })).toBeUndefined();
    expect(stalePlanReason({ dependencies: [dep], planFinishedAt: "kaputt", planExternal: [], openExternal: [] })).toBeUndefined();
  });
});

describe("replanComment, replanTrigger, planWaitComment", () => {
  it("ignoriert nach dem Plan (nicht done) → veraltet; ohne ignoredAfterPlan, ohne Plan-Zeitpunkt oder doppelt mit done → keine Doppelzählung", () => {
    const dep = task("1", { status: "cancelled", updatedAt: "2026-12-07T13:00:00.000Z" });
    const input = { dependencies: [dep], planFinishedAt: "2026-12-07T12:00:00.000Z", planExternal: [], openExternal: [] };
    const done = (id: string, updatedAt: string) => task(id, { status: "done", updatedAt });
    expect(stalePlanReason({ ...input, ignoredAfterPlan: new Set(["1"]) })).toEqual({ dependencies: [dep], external: [] });
    expect(stalePlanReason({ ...input, ignoredAfterPlan: new Set() })).toBeUndefined();
    expect(stalePlanReason({ ...input, planFinishedAt: undefined, ignoredAfterPlan: new Set(["1"]) })).toBeUndefined();
    const both = task("2", { status: "cancelled" });
    expect(stalePlanReason({ ...input, dependencies: [both], ticketCompleted: new Set(["2"]), ignoredAfterPlan: new Set(["2"]) })?.dependencies).toEqual([both]);
    const merged = done("3", "2026-12-07T13:00:00.000Z");
    expect(stalePlanReason({ ...input, dependencies: [merged], ignoredAfterPlan: new Set(["3"]) })?.dependencies).toEqual([merged]);
  });

  it("replanComment nennt ignorierte Abhängigkeiten", () => {
    expect(replanComment({ merged: [], closed: [], ignored: ["#117"] })).toBe("Plan wird neu erstellt, weil #117 inzwischen ignoriert wurde");
    expect(replanComment({ merged: [], closed: [], ignored: ["#1", "#2"] })).toBe("Plan wird neu erstellt, weil #1, #2 inzwischen ignoriert wurden");
  });

  it("replanComment nennt gemergte Abhängigkeiten und geschlossene externe Blocker", () => {
    expect(replanComment({ merged: ["#31"], closed: [] })).toBe("Plan wird neu erstellt, weil #31 inzwischen gemergt ist");
    expect(replanComment({ merged: [], closed: ["other/lib#9"] })).toBe("Plan wird neu erstellt, weil other/lib#9 inzwischen geschlossen ist");
    expect(replanComment({ merged: ["#1", "#2"], closed: [] })).toBe("Plan wird neu erstellt, weil #1, #2 inzwischen gemergt sind");
    expect(replanComment({ merged: ["#1"], closed: ["o/l#9"] })).toBe("Plan wird neu erstellt, weil #1 inzwischen gemergt ist und o/l#9 inzwischen geschlossen ist");
  });

  it("replanComment entschärft Texte aus dem Ticket (Mentions)", () => {
    expect(replanComment({ merged: [], closed: ["owner/@evil#5"] })).not.toContain("@evil");
  });

  it("replanTrigger ist stabil: sortiert, aus Abhängigkeiten und externen Blockern", () => {
    expect(replanTrigger({ dependencies: [task("b"), task("a")], external: ["o/l#9"] })).toBe(replanTrigger({ dependencies: [task("a"), task("b")], external: ["o/l#9"] }));
    expect(replanTrigger({ dependencies: [task("a")], external: [] })).not.toBe(replanTrigger({ dependencies: [task("b")], external: [] }));
  });

  it("dependencyRef: Kurzform im selben Repo, sonst Kurz-ID", () => {
    const self = task("self");
    expect(dependencyRef(self, task("31", { source: { kind: "tracker", externalId: "a/b#31" } }))).toBe("#31");
    expect(dependencyRef(self, task("x1234567890", { source: { kind: "chat" } }))).toBe("Aufgabe x1234567");
  });

  it("planWaitComment: „Plane, sobald #31 gemergt ist“; abgebrochen und fehlgeschlagen werden genannt; externe Blocker: geschlossen", () => {
    expect(planWaitComment([{ ref: "#31", state: "noch nicht gemergt" }])).toBe("Plane, sobald #31 gemergt ist");
    expect(planWaitComment([{ ref: "#31", state: "abgebrochen" }])).toBe("Plane, sobald #31 gemergt ist (abgebrochen)");
    expect(planWaitComment([{ ref: "#31", state: "fehlgeschlagen" }])).toBe("Plane, sobald #31 gemergt ist (fehlgeschlagen)");
    expect(planWaitComment([{ ref: "#5", state: "noch nicht gemergt" }, { ref: "o/l#9", state: "offen" }])).toBe("Plane, sobald #5 gemergt ist und o/l#9 geschlossen ist");
    expect(planWaitComment([{ ref: "owner/@evil#5", state: "offen" }])).not.toContain("@evil");
  });

  it("planWaitComment passt zu waitItems und waitKey (einmal je Stand)", () => {
    const self = task("self");
    const items = waitItems(self, [task("31", { status: "in-review" }), task("32", { status: "done" })], ["o/l#9"]);
    expect(planWaitComment(items)).toBe("Plane, sobald #31 gemergt ist und o/l#9 geschlossen ist");
    expect(waitKey("self", items)).toBe("waiting:self:#31 (noch nicht gemergt),o/l#9 (offen)");
  });
});

describe("Entscheidung 0028: Schließgrund und Ignorieren", () => {
  const all = [task("1"), task("2"), task("3")];
  it("mapBlockers: `completed` nur bei geschlossen und Grund „completed“; „not_planned“, fehlender Grund und offen zählen nicht", () => {
    const mapped = mapBlockers(all[0] as Task, [
      { externalId: "a/b#2", closed: true, closeReason: "completed" },
      { externalId: "a/b#3", closed: true, closeReason: "not_planned" },
    ], all);
    expect(mapped.deps).toEqual(["2", "3"]);
    expect(mapped.completed).toEqual(["2"]);
    expect(mapBlockers(all[0] as Task, [{ externalId: "a/b#2", closed: true }], all).completed).toEqual([]);
    expect(mapBlockers(all[0] as Task, [{ externalId: "a/b#2", closed: false, closeReason: "completed" }], all).completed).toEqual([]);
  });

  it("isDependencySatisfied: done, Ticket completed oder ignoriert; abgebrochen allein nicht", () => {
    const none = new Set<string>();
    expect(isDependencySatisfied(task("s"), task("d", { status: "done" }), none)).toBe(true);
    expect(isDependencySatisfied(task("s"), task("d", { status: "cancelled" }), new Set(["d"]))).toBe(true);
    expect(isDependencySatisfied(task("s", { ignoredDependencies: ["d"] }), task("d", { status: "failed" }), none)).toBe(true);
    expect(isDependencySatisfied(task("s"), task("d", { status: "cancelled" }), none)).toBe(false);
    expect(isDependencySatisfied(task("s", { ignoredDependencies: ["x"] }), task("d", { status: "cancelled" }), none)).toBe(false);
  });

  it("canIgnore: nur cancelled, rejected, failed", () => {
    expect(["cancelled", "rejected", "failed"].every((s) => canIgnore(s as Task["status"]))).toBe(true);
    expect(["new", "planning", "queued", "running", "in-review", "done"].some((s) => canIgnore(s as Task["status"]))).toBe(false);
  });

  it("waitItems: erfüllte und ignorierte Abhängigkeiten erzeugen keinen Eintrag", () => {
    const self = task("s", { ignoredDependencies: ["c"] });
    const deps = [task("a", { status: "done" }), task("b", { status: "cancelled" }), task("c", { status: "failed" }), task("d", { status: "rejected" })];
    expect(waitItems(self, deps, [], new Set(["b"]))).toEqual([{ ref: "#d", state: "abgelehnt" }]);
    expect(waitItems(self, deps, []).map((i) => i.ref)).toEqual(["#b", "#d"]);
  });

  it("stalePlanReason: per Ticket erfüllte Abhängigkeit nach dem Plan zählt, schon beim Plan erfüllte nicht", () => {
    const dep = task("d", { status: "cancelled", updatedAt: "2026-12-07T09:00:00.000Z" });
    const base = { dependencies: [dep], planFinishedAt: "2026-12-07T10:00:00.000Z", planExternal: [], openExternal: [] };
    expect(stalePlanReason({ ...base, ticketCompleted: new Set(["d"]), planTicketCompleted: [] })?.dependencies).toEqual([dep]);
    expect(stalePlanReason({ ...base, ticketCompleted: new Set(["d"]), planTicketCompleted: ["d"] })).toBeUndefined();
    expect(stalePlanReason(base)).toBeUndefined();
  });

  it("dependencyEndedComment: Zustandswort je Status, Referenz entschärft", () => {
    expect(dependencyEndedComment("#117", "cancelled")).toBe("#117 wurde abgebrochen; ignorieren in der Web-UI oder Ticket schließen");
    expect(dependencyEndedComment("#117", "rejected")).toContain("wurde abgelehnt");
    expect(dependencyEndedComment("#117", "failed")).toContain("ist fehlgeschlagen");
    expect(dependencyEndedComment("@evil/x#1", "cancelled")).not.toContain("@evil");
  });
});
