import { describe, expect, it } from "vitest";
import type { Project, Task } from "@quine/plugin-sdk";
import { waitReasonOf, type WaitReasonInput, type WorkerSlots } from "../src/wait-reason.js";

const task = (over: Partial<Task> = {}): Task => ({ id: "t1", projectId: "p1", title: "T", body: "", source: { kind: "chat" }, status: "queued", priority: 1, dependsOn: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", ...over });
const project = (over: Partial<Project> = {}): Project => ({ id: "p1", name: "P", repoUrl: "x", scmPlugin: "scm", automation: "autopilot", intakeLabel: "quine", maxParallelRuns: 2, ...over });
const worker = (over: Partial<WorkerSlots> = {}): WorkerSlots => ({ workerId: "w1", reachable: true, capacity: 1, jobs: [], ...over });
const input = (over: Partial<WaitReasonInput> = {}): WaitReasonInput => ({
  task: task(),
  project: project(),
  runs: [],
  projectLoad: 0,
  projectPaused: false,
  taskPaused: false,
  allowedWorkers: [],
  workers: [worker()],
  openDependencies: [],
  externalBlockers: [],
  planEarly: false,
  ...over,
});

describe("waitReasonOf", () => {
  it("startbar: kein Grund", () => {
    expect(waitReasonOf(input())).toBeUndefined();
  });

  it("andere Status und laufende Läufe warten nicht", () => {
    expect(waitReasonOf(input({ task: task({ status: "running" }), projectPaused: true }))).toBeUndefined();
    expect(waitReasonOf(input({ task: task({ status: "planning" }), runs: [{ status: "running" }], projectPaused: true }))).toBeUndefined();
  });

  it("Varianten: Planer n von m bzw. Varianten werden bewertet; Pausen und fehlende Worker gehen vor", () => {
    const planning = task({ status: "planning" });
    expect(waitReasonOf(input({ task: planning, variants: { planner: { number: 2, of: 3 } } }))).toEqual({ code: "planner-variants", params: { number: 2, of: 3 } });
    expect(waitReasonOf(input({ task: planning, variants: { reviewing: true } }))).toEqual({ code: "variants-review", params: {} });
    expect(waitReasonOf(input({ task: planning, variants: { reviewing: true }, projectPaused: true }))?.code).toBe("paused-project");
    expect(waitReasonOf(input({ task: planning, variants: { planner: { number: 1, of: 2 } }, workers: [] }))?.code).toBe("no-worker");
    // läuft gerade ein Lauf, wartet die Aufgabe nicht
    expect(waitReasonOf(input({ task: planning, runs: [{ status: "running" }], variants: { planner: { number: 1, of: 2 } } }))).toBeUndefined();
    expect(waitReasonOf(input({ task: task({ status: "queued" }), variants: { planner: { number: 1, of: 2 } } }))).toBeUndefined();
  });

  it("kein Worker frei: nennt die belegenden Aufgaben", () => {
    const busy = worker({ jobs: [{ taskId: "x", runId: "r", kind: "build" }] });
    expect(waitReasonOf(input({ workers: [busy] }))).toEqual({ code: "slots-busy", params: { workers: [{ workerId: "w1", capacity: 1, busyWith: [{ taskId: "x", runId: "r", kind: "build" }] }] } });
    // ein freier Platz bei einem anderen Worker genügt
    expect(waitReasonOf(input({ workers: [busy, worker({ workerId: "w2" })] }))).toBeUndefined();
    // mehr Plätze als Jobs
    expect(waitReasonOf(input({ workers: [{ ...busy, capacity: 2 }] }))).toBeUndefined();
  });

  it("startbare Aufgaben davor: behind-priority nennt, wer davor liegt", () => {
    const busy = worker({ jobs: [{ taskId: "x", runId: "r", kind: "plan" }] });
    const ahead = [
      { taskId: "a", title: "Fix", priority: 3, prWork: true },
      { taskId: "b", title: "Plan", priority: 0, prWork: false },
    ];
    expect(waitReasonOf(input({ workers: [busy], ahead }))).toEqual({ code: "behind-priority", params: { count: 2, ahead } });
    // ohne Aufgaben davor bleibt es bei der Belegung; ist ein Platz frei, gibt es keinen Grund
    expect(waitReasonOf(input({ workers: [busy], ahead: [] }))?.code).toBe("slots-busy");
    expect(waitReasonOf(input({ workers: [worker()], ahead }))).toBeUndefined();
    // Pausen und andere Gründe gehen vor
    expect(waitReasonOf(input({ workers: [busy], ahead, projectPaused: true }))?.code).toBe("paused-project");
  });

  it("reservierter Platz: nur der letzte Platz frei, Nacharbeit darf, neue Planung wartet", () => {
    const w = worker({ capacity: 2, jobs: [{ taskId: "x", runId: "r", kind: "plan" }] });
    const reason = waitReasonOf(input({ workers: [w], reserveForPrWork: 1 }));
    expect(reason).toEqual({ code: "slots-busy", params: { workers: [{ workerId: "w1", capacity: 2, busyWith: [{ taskId: "x", runId: "r", kind: "plan" }] }], reserved: 1 } });
    expect(waitReasonOf(input({ workers: [w], reserveForPrWork: 1, prWork: true }))).toBeUndefined();
    expect(waitReasonOf(input({ workers: [w], reserveForPrWork: 0 }))).toBeUndefined();
    // Kapazität 1: keine Reservierung
    expect(waitReasonOf(input({ workers: [worker()], reserveForPrWork: 1 }))).toBeUndefined();
    // mit Aufgabe davor: behind-priority
    const ahead = [{ taskId: "a", title: "Fix", priority: 3, prWork: true }];
    expect(waitReasonOf(input({ workers: [w], reserveForPrWork: 1, ahead }))?.code).toBe("behind-priority");
  });

  it("kein Worker erreichbar", () => {
    expect(waitReasonOf(input({ workers: [] }))?.code).toBe("no-worker");
    expect(waitReasonOf(input({ workers: [worker({ reachable: false })] }))?.code).toBe("no-worker");
  });

  it("Worker-Zuordnung passt nicht", () => {
    expect(waitReasonOf(input({ allowedWorkers: ["stark"] }))).toEqual({ code: "worker-not-assigned", params: { allowed: ["stark"] } });
    expect(waitReasonOf(input({ allowedWorkers: ["stark"], workers: [worker({ workerId: "stark", reachable: false })] }))?.code).toBe("worker-not-assigned");
    expect(waitReasonOf(input({ allowedWorkers: ["stark"], workers: [worker({ workerId: "stark" })] }))).toBeUndefined();
  });

  it("maxParallelRuns des Projekts", () => {
    expect(waitReasonOf(input({ projectLoad: 2 }))).toEqual({ code: "project-limit", params: { max: 2, running: 2 } });
    expect(waitReasonOf(input({ projectLoad: 1 }))).toBeUndefined();
  });

  it("Abhängigkeit offen", () => {
    const dep = { id: "d1", title: "Vorher", status: "running" as const };
    expect(waitReasonOf(input({ openDependencies: [dep] }))).toEqual({ code: "dependency-open", params: { dependencies: [dep] } });
    // planEarly: die Planung wartet nicht, der Build schon
    expect(waitReasonOf(input({ task: task({ status: "planning" }), openDependencies: [dep], planEarly: true }))).toBeUndefined();
    expect(waitReasonOf(input({ openDependencies: [dep], planEarly: true }))?.code).toBe("dependency-open");
  });

  it("Aufgabe pausiert", () => {
    expect(waitReasonOf(input({ taskPaused: true }))).toEqual({ code: "paused-task", params: {} });
  });

  it("Projekt pausiert", () => {
    expect(waitReasonOf(input({ projectPaused: true }))).toEqual({ code: "paused-project", params: {} });
  });

  it("Limit des Agenten bis …", () => {
    expect(waitReasonOf(input({ runs: [{ status: "limit-paused" }], limitUntil: "2026-01-01T12:00:00Z" }))).toEqual({ code: "agent-limit", params: { until: "2026-01-01T12:00:00Z" } });
    expect(waitReasonOf(input({ runs: [{ status: "limit-paused" }] }))).toEqual({ code: "agent-limit", params: {} });
  });

  it("externer Blocker", () => {
    expect(waitReasonOf(input({ externalBlockers: ["#7"] }))).toEqual({ code: "external-blocker", params: { blockers: ["#7"] } });
  });

  it("Vorrang wie im Scheduler: Projektpause vor Aufgabenpause vor Zuordnung vor Limit vor Abhängigkeit vor Worker", () => {
    const dep = { id: "d1", title: "x", status: "queued" as const };
    const all = input({ projectPaused: true, taskPaused: true, allowedWorkers: ["a"], projectLoad: 5, runs: [{ status: "limit-paused" }], openDependencies: [dep], externalBlockers: ["#1"], workers: [] });
    const codes: string[] = [];
    let current = all;
    for (const patch of [
      { projectPaused: false },
      { taskPaused: false },
      { allowedWorkers: [] },
      { projectLoad: 0 },
      { runs: [] },
      { openDependencies: [] },
      { externalBlockers: [] },
    ] as Partial<WaitReasonInput>[]) {
      codes.push(waitReasonOf(current)?.code ?? "none");
      current = { ...current, ...patch };
    }
    codes.push(waitReasonOf(current)?.code ?? "none");
    expect(codes).toEqual(["paused-project", "paused-task", "worker-not-assigned", "project-limit", "agent-limit", "dependency-open", "external-blocker", "no-worker"]);
  });

  it("Job schon vergeben (Lauf queued): nur der Worker fehlt", () => {
    const dep = { id: "d1", title: "x", status: "queued" as const };
    expect(waitReasonOf(input({ runs: [{ status: "queued" }], openDependencies: [dep] }))).toBeUndefined();
  });
});

describe("waitReasonOf: Betriebszeit", () => {
  it("outside-hours mit und ohne nächstes Fenster; Phase aus dem Status", () => {
    expect(waitReasonOf(input({ outsideHours: { next: "2026-12-14T07:00:00.000Z" } }))).toEqual({ code: "outside-hours", params: { scope: "build", next: "2026-12-14T07:00:00.000Z" } });
    expect(waitReasonOf(input({ task: task({ status: "planning" }), outsideHours: {} }))).toEqual({ code: "outside-hours", params: { scope: "plan" } });
    expect(waitReasonOf(input({ outsideHours: undefined }))).toBeUndefined();
  });

  it("Reihenfolge: nach pausiert, vor Worker-Zuordnung und Projekt-Limit", () => {
    const closed = { next: "2026-12-14T07:00:00.000Z" };
    expect(waitReasonOf(input({ outsideHours: closed, projectPaused: true }))?.code).toBe("paused-project");
    expect(waitReasonOf(input({ outsideHours: closed, taskPaused: true }))?.code).toBe("paused-task");
    expect(waitReasonOf(input({ outsideHours: closed, allowedWorkers: ["x"], projectLoad: 5 }))?.code).toBe("outside-hours");
  });

  it("laufender Lauf wartet nicht", () => {
    expect(waitReasonOf(input({ task: task({ status: "planning" }), runs: [{ status: "running" }], outsideHours: {} }))).toBeUndefined();
  });
});
