import { describe, expect, it } from "vitest";
import { ctxDe, tDe } from "./helpers/i18n";
import { jobKindText, jobsByTask, runtimeShort, runtimeText, unreachableText, workerInfos, workerShortName } from "@/lib/worker-jobs";

const now = new Date("2026-12-09T12:00:00Z");
const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
const effective = (n: number) => ({ "worker.concurrency": { value: n, source: "env" as const }, "agent.timeoutMs": { value: 1, source: "default" as const } });
const job = (taskId: string, kind: string, startedAt = ago(12)) => ({ jobId: `j-${taskId}`, runId: "r", taskId, kind, startedAt });
const report = (workerId: string, jobs: ReturnType<typeof job>[], extra: object = {}) => ({ workerId, reachable: true, reportedAt: "2026-12-09T11:59:00Z", effective: effective(2), jobs, ...extra });
const task = (id: string, extra: object = {}) => ({ id, title: `Titel ${id}`, projectId: "p1", status: "running" as const, source: { kind: "tracker" as const, externalId: "owner/repo#80" }, ...extra });

describe("Kurzname", () => {
  it("kürzt worker-<hex> auf vier Zeichen", () => {
    expect(workerShortName("worker-ab12cd34")).toBe("worker-ab12");
    expect(workerShortName("mein-worker")).toBe("mein-worker");
  });
});

describe("Art des Jobs", () => {
  it("plan, build, review, CI-Reparatur, unbekannt", () => {
    expect(jobKindText(tDe, "plan")).toBe("plant");
    expect(jobKindText(tDe, "build", "running")).toBe("baut");
    expect(jobKindText(tDe, "build", "in-review")).toBe("repariert CI");
    expect(jobKindText(tDe, "review", "in-review")).toBe("prüft");
    expect(jobKindText(tDe, "seltsam")).toBe("seltsam");
  });
});

describe("Laufzeit", () => {
  it("Minuten, Stunden, gerade gestartet", () => {
    expect(runtimeText(tDe, ago(0), now)).toBe("gerade gestartet");
    expect(runtimeText(tDe, ago(12), now)).toBe("seit 12 min");
    expect(runtimeText(tDe, ago(65), now)).toBe("seit 1 h 5 min");
    expect(runtimeText(tDe, ago(180), now)).toBe("seit 3 h");
    expect(runtimeText(tDe, ago(60 * 50), now)).toBe("seit 2 d");
    expect(runtimeText(tDe, "kaputt", now)).toBe("");
    expect(runtimeShort(tDe, ago(12), now)).toBe("12 min");
  });
});

describe("nicht erreichbar", () => {
  it("Text nur bei nicht erreichbaren Workern", () => {
    expect(unreachableText(ctxDe, { reachable: true, reportedAt: ago(1) })).toBe("");
    expect(unreachableText(ctxDe, { reachable: false, reportedAt: "2026-12-09T10:00:00Z" })).toMatch(/^nicht erreichbar seit 09\.12\.26/);
    expect(unreachableText(ctxDe, { reachable: false, reportedAt: "kaputt" })).toBe("nicht erreichbar");
  });
});

describe("workerInfos", () => {
  const projects = [{ id: "p1", name: "Projekt Eins" }];

  it("ordnet Job → Aufgabe, Projekt, Art, Ticketnummer und Link zu", () => {
    const [w] = workerInfos(ctxDe, [report("worker-ab12cd34", [job("t1", "build")])], [task("t1")], projects);
    expect(w).toMatchObject({ shortName: "worker-ab12", capacity: 2, reachable: true });
    expect(w?.jobs[0]).toMatchObject({ kindText: "baut", ticket: "#80", title: "Titel t1", project: "Projekt Eins", href: "/tasks/t1" });
  });

  it("CI-Reparatur: Bau-Job einer Aufgabe in Prüfung", () => {
    const [w] = workerInfos(ctxDe, [report("w", [job("t1", "build")])], [task("t1", { status: "in-review" })], projects);
    expect(w?.jobs[0]?.kindText).toBe("repariert CI");
  });

  it("unbekannte Aufgabe: nur Kennung, kein Titel, kein Link", () => {
    const [w] = workerInfos(ctxDe, [report("w", [job("geheim", "plan")])], [], projects);
    expect(w?.jobs[0]).toMatchObject({ kindText: "plant", taskId: "geheim", title: undefined, href: undefined, ticket: undefined, project: undefined });
  });

  it("Chat-Aufgabe ohne Ticketnummer; nicht erreichbarer Worker mit Text; Fallback 1 Platz", () => {
    const chat = task("t2", { source: { kind: "chat" } });
    const [w] = workerInfos(ctxDe, [report("w", [job("t2", "plan")], { reachable: false, reportedAt: "2026-12-09T10:00:00Z", effective: {} })], [chat], projects);
    expect(w?.jobs[0]?.ticket).toBeUndefined();
    expect(w?.unreachable).toContain("nicht erreichbar seit");
    expect(w?.capacity).toBe(1);
  });

  it("jüngste Meldung zuerst; jobsByTask ignoriert nicht erreichbare Worker", () => {
    const infos = workerInfos(ctxDe, [report("b", [job("t1", "build")], { reachable: false }), report("a", [job("t1", "build")], { reportedAt: "2026-12-09T11:00:00Z" })], [task("t1")], projects);
    expect(infos.map((i) => i.workerId)).toEqual(["b", "a"]);
    expect(jobsByTask(infos).get("t1")?.worker.workerId).toBe("a");
  });
});
