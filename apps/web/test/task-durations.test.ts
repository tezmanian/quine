import { describe, expect, it } from "vitest";
import { SETUP_PREFIX, buildStageTimeline, setupWindow } from "@/lib/task-durations";

const T = (m: number, s = 0): string => new Date(Date.UTC(2026, 11, 1, 10, m, s)).toISOString();
const task = { createdAt: T(0), status: "done" };
const run = (id: string, phase: string, a?: number, b?: number, extra: Record<string, unknown> = {}) =>
  ({ id, phase, agent: "x", status: "succeeded", ...(a !== undefined ? { startedAt: T(a) } : {}), ...(b !== undefined ? { finishedAt: T(b) } : {}), ...extra }) as never;
const min = 60_000;

describe("buildStageTimeline", () => {
  it("leere Eingabe", () => {
    const r = buildStageTimeline({ task, runs: [] });
    expect(r.rows).toEqual([]);
    expect(r.spanMs).toBe(0);
  });

  it("einzelner Lauf ohne Lücke = nur Arbeit", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "plan", 0, 5)] });
    expect(r.rows[0]!.segments.map((s) => s.kind)).toEqual(["work"]);
    expect(r.agentWorkingMs).toBe(5 * min);
    expect(r.waitingForYouMs).toBe(0);
  });

  it("Lücke vor dem Lauf = Worker", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "plan", 2, 5)] });
    expect(r.rows[0]!.segments[0]).toMatchObject({ kind: "wait", reason: "worker", ms: 2 * min });
    expect(r.otherWaitMs).toBe(2 * min);
  });

  it("Lücke Planende → Freigabe = Mensch, danach Worker", () => {
    const plans = [{ id: "p", approval: { by: "u", at: T(10), decision: "approved" } }] as never;
    const r = buildStageTimeline({ task, plans, runs: [run("a", "plan", 0, 5), run("b", "build", 11, 20)] });
    const segs = r.rows[1]!.segments;
    expect(segs[0]).toMatchObject({ reason: "human", ms: 5 * min });
    expect(segs[1]).toMatchObject({ reason: "worker", ms: 1 * min });
    expect(r.waitingForYouMs).toBe(5 * min);
  });

  it("Setup-Fenster wird getrennt von Arbeit ausgewiesen", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "build", 0, 10)], setups: [{ runId: "a", from: T(0), to: T(3) }] });
    expect(r.rows[0]!.segments.map((s) => [s.kind, s.ms])).toEqual([["setup", 3 * min], ["work", 7 * min]]);
    expect(r.agentWorkingMs).toBe(7 * min);
    expect(r.setupMs).toBe(3 * min);
  });

  it("limit-paused = Betriebszeit", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "build", 0, 5, { status: "limit-paused" }), run("b", "build", 8, 10)] });
    expect(r.rows[0]!.segments[0]).toMatchObject({ reason: "uptime" });
    expect(r.rows[1]!.segments[0]).toMatchObject({ reason: "uptime", ms: 3 * min });
    expect(r.agentWorkingMs).toBe(2 * min);
  });

  it("Nachbesserung nach PR = Mensch", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "build", 0, 5, { pullRequest: { number: 1, url: "u" } }), run("b", "build", 15, 20)] });
    expect(r.rows[1]!.segments[0]).toMatchObject({ reason: "human", ms: 10 * min });
  });

  it("Abhängigkeit bis zum Ende der Ignorierung", () => {
    const r = buildStageTimeline({ task: { ...task, ignoredLog: [{ at: T(4) }] }, runs: [run("a", "plan", 5, 6)] });
    expect(r.rows[0]!.segments[0]).toMatchObject({ reason: "dependency", ms: 4 * min });
    expect(r.rows[0]!.segments[1]).toMatchObject({ reason: "worker", ms: 1 * min });
  });

  it("laufender Lauf und offene Wartezeit enden bei now", () => {
    const running = buildStageTimeline({ task: { ...task, status: "running" }, runs: [run("a", "build", 0, undefined, { status: "running" })], now: T(7) });
    expect(running.agentWorkingMs).toBe(7 * min);
    const open = buildStageTimeline({ task: { ...task, status: "in-review" }, runs: [run("a", "build", 0, 5)], now: T(15) });
    expect(open.rows.at(-1)!.segments[0]).toMatchObject({ reason: "human", ms: 10 * min });
    expect(open.waitingForYouMs).toBe(10 * min);
  });

  it("offene Wartezeit nutzt waitReason", () => {
    const r = buildStageTimeline({ task: { ...task, status: "queued", waitReason: { code: "agent-limit", params: {} } }, runs: [run("a", "build", 0, 5)], now: T(9) });
    expect(r.rows.at(-1)!.segments[0]).toMatchObject({ reason: "uptime", ms: 4 * min });
  });

  it("Läufe ohne startedAt werden übersprungen, falsche Reihenfolge ergibt nie negative Dauer", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "plan"), run("b", "plan", 5, 2)] });
    expect(r.rows).toHaveLength(1);
    for (const s of r.rows.flatMap((x) => x.segments)) expect(s.ms).toBeGreaterThanOrEqual(0);
    expect(r.spanMs).toBeGreaterThanOrEqual(0);
  });

  it("parallele Läufe zählen nicht doppelt", () => {
    const r = buildStageTimeline({ task, runs: [run("a", "review", 0, 10), run("b", "review", 2, 8)] });
    expect(r.agentWorkingMs).toBe(10 * min);
  });
});

describe("setupWindow", () => {
  const ev = (seq: number, at: string, text: string) => ({ seq, at, event: { type: "message", text } }) as never;
  it("Präfix ist fixiert", () => expect(SETUP_PREFIX).toBe("Vorbereitung:"));
  it("ohne Präfix-Meldungen undefined", () => {
    expect(setupWindow([ev(1, T(0), "hallo")])).toBeUndefined();
    expect(setupWindow([])).toBeUndefined();
  });
  it("erste bis letzte Meldung", () => {
    expect(setupWindow([ev(1, T(1), "Vorbereitung: a"), ev(2, T(2), "x"), ev(3, T(3), "Vorbereitung: b")])).toEqual({ from: T(1), to: T(3) });
  });
});
