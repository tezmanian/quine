import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentEvent, Logger } from "@quine/plugin-sdk";
import { lastModelOf, modelNames, RunUsage, aggregate, aggregateByAgent, aggregateByRole, attribute, stageOf, summarize, windowStart, type RunUsageEntry } from "../src/run-usage.js";
import { mcpSetup } from "./mcp-helpers.js";
import { setup, tempDir } from "./helpers.js";

const ctx = { taskId: "t1", projectId: "p1", stage: "build" as const };
const usage = (u: Partial<Extract<AgentEvent, { type: "usage" }>>): AgentEvent => ({ type: "usage", ...u });

function capture(): { log: Logger; warnings: string[] } {
  const warnings: string[] = [];
  const noop = (): void => undefined;
  return { log: { debug: noop, info: noop, warn: (m: string) => void warnings.push(m), error: noop }, warnings };
}
const make = (dataDir = tempDir(), log: Logger = capture().log, now = () => new Date("2026-12-11T10:00:00Z")): RunUsage => new RunUsage({ dataDir, log, now });

describe("stageOf", () => {
  it("Stufe aus Phase und fix.kind", () => {
    expect(stageOf({ phase: "plan" })).toBe("plan");
    expect(stageOf({ phase: "plan-review" })).toBe("plan-review");
    expect(stageOf({ phase: "build" })).toBe("build");
    expect(stageOf({ phase: "build", fix: { kind: "ci" } })).toBe("ci-fix");
    expect(stageOf({ phase: "build", fix: { kind: "conflict" } })).toBe("conflict-fix");
    expect(stageOf({ phase: "build", fix: { kind: "feedback" } })).toBe("build");
    expect(stageOf({ phase: "review" })).toBe("review");
    expect(stageOf({ phase: "learner" })).toBe("learner");
  });
});

describe("RunUsage: Speicher", () => {
  it("speichert und liest nach einem Neustart wieder", async () => {
    const dir = tempDir();
    await make(dir).record("r1", ctx, [usage({ tokens: 10, costUsd: 0.25, models: [{ model: "m", input: 4 }] })]);
    const again = await make(dir).get("r1");
    expect(again).toEqual({ ...ctx, at: "2026-12-11T10:00:00.000Z", tokens: 10, costUsd: 0.25, models: [{ model: "m", input: 4 }] });
  });

  it("die letzte Meldung zählt, nichts wird addiert", async () => {
    const u = make();
    await u.record("r1", ctx, [usage({ tokens: 10, costUsd: 1 })]);
    await u.record("r1", ctx, [usage({ tokens: 30, costUsd: 2 }), usage({ tokens: 50, costUsd: 3 })]);
    expect(await u.get("r1")).toMatchObject({ tokens: 50, costUsd: 3 });
  });

  it("Tokens ohne Kosten überschreiben eine frühere Kostenmeldung nicht", async () => {
    const u = make();
    await u.record("r1", ctx, [usage({ tokens: 10, costUsd: 1, models: [{ model: "m" }] })]);
    await u.record("r1", ctx, [usage({ tokens: 99 })]);
    expect(await u.get("r1")).toMatchObject({ tokens: 99, costUsd: 1, models: [{ model: "m" }] });
  });

  it("nur limitHit oder keine usage-Ereignisse: nichts wird gespeichert", async () => {
    const dir = tempDir();
    const u = make(dir);
    await u.record("r1", ctx, [usage({ limitHit: true }), { type: "message", text: "x" }]);
    expect(await u.get("r1")).toBeUndefined();
    expect(existsSync(join(dir, "run-usage.json"))).toBe(false);
  });

  it("kaputte Datei = leer, mit Warnung; danach wird neu geschrieben", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "run-usage.json"), "{kaputt");
    const c = capture();
    const u = make(dir, c.log);
    expect(await u.list()).toEqual([]);
    expect(c.warnings.some((w) => w.includes("run-usage.json"))).toBe(true);
    await u.record("r1", ctx, [usage({ tokens: 1 })]);
    expect(JSON.parse(readFileSync(join(dir, "run-usage.json"), "utf8")).runs.r1.tokens).toBe(1);
  });

  it("atomar: keine temporäre Datei bleibt; gleichzeitige Meldungen gehen nicht verloren", async () => {
    const dir = tempDir();
    const u = make(dir);
    await Promise.all(Array.from({ length: 20 }, (_, i) => u.record(`r${i}`, ctx, [usage({ tokens: i + 1 })])));
    expect(await u.list()).toHaveLength(20);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, "run-usage.json"), "utf8")).runs)).toHaveLength(20);
  });

  it("importState überschreibt nie, exportState liefert je Aufgabe", async () => {
    const u = make();
    await u.record("r1", ctx, [usage({ tokens: 1 })]);
    const other = { taskId: "t2", projectId: "p1", stage: "plan" as const, at: "2026-12-01T00:00:00.000Z", tokens: 5 };
    await u.importState({ t1: { r1: { ...ctx, at: "x", tokens: 999 } }, t2: { r2: other } });
    expect((await u.get("r1"))?.tokens).toBe(1);
    expect(await u.get("r2")).toEqual(other);
    expect(await u.exportState(["t2"])).toEqual({ t2: { r2: other } });
    expect(await u.exportState(["t9"])).toEqual({});
  });
});

describe("Summen", () => {
  const e = (stage: RunUsageEntry["stage"], over: Partial<RunUsageEntry>): RunUsageEntry => ({ taskId: "t", projectId: "p", stage, at: "2026-12-11T10:00:00.000Z", ...over });

  it("Summe, je Stufe, je Modell; Gleitkomma wird nicht gerundet", () => {
    const s = summarize([
      e("plan", { tokens: 100, costUsd: 0.1, models: [{ model: "a", input: 60, output: 40, costUsd: 0.1 }] }),
      e("build", { tokens: 200, costUsd: 0.2, models: [{ model: "a", input: 100, costUsd: 0.15 }, { model: "b", output: 100, costUsd: 0.05 }] }),
    ]);
    expect(s.costUsd).toBe(0.1 + 0.2);
    expect(s.tokens).toBe(300);
    expect(s.incomplete).toBe(false);
    expect(s.byStage).toEqual({ plan: { runs: 1, tokens: 100, costUsd: 0.1 }, build: { runs: 1, tokens: 200, costUsd: 0.2 } });
    expect(s.byModel["a"]).toEqual({ tokens: 200, costUsd: 0.1 + 0.15 });
    expect(s.byModel["b"]).toEqual({ tokens: 100, costUsd: 0.05 });
  });

  it("Modellnamen wie __proto__ und constructor verschmutzen keine Prototypen", () => {
    const s = summarize([e("plan", { models: [{ model: "__proto__", input: 5, costUsd: 1 }, { model: "constructor", output: 7 }] })]);
    expect(Object.entries(s.byModel).map(([k, v]) => [k, v.tokens])).toEqual([["__proto__", 5], ["constructor", 7]]);
    expect(({} as Record<string, unknown>)["tokens"]).toBeUndefined();
    expect((Object as unknown as Record<string, unknown>)["tokens"]).toBeUndefined();
    expect(aggregate([e("plan", { models: [{ model: "__proto__", input: 5 }] })]).byModel).toEqual([{ model: "__proto__", tokens: 5, costUsd: 0 }]);
  });

  it("ein Lauf mit Tokens ohne Kosten: Tokens zählen, Summe ist unvollständig", () => {
    const s = summarize([e("plan", { tokens: 100, costUsd: 1 }), e("review", { tokens: 50 })]);
    expect(s).toMatchObject({ tokens: 150, costUsd: 1, incomplete: true });
    expect(summarize([e("plan", {})]).incomplete).toBe(false);
  });

  it("Aggregation nach Tag (UTC), Stufe und Modell im Zeitraum; to schließt den Tag ein", () => {
    const runs = [
      e("plan", { at: "2026-12-09T23:59:59.000Z", tokens: 1, costUsd: 1 }),
      e("build", { at: "2026-12-10T00:00:00.000Z", tokens: 2, costUsd: 2, models: [{ model: "m", costUsd: 2 }] }),
      e("build", { at: "2026-12-10T23:59:59.000Z", tokens: 3, costUsd: 3 }),
      e("review", { at: "2026-12-11T00:00:00.000Z", tokens: 4, costUsd: 4 }),
    ];
    const a = aggregate(runs, { from: "2026-12-10", to: "2026-12-10" });
    expect(a.total).toMatchObject({ tokens: 5, costUsd: 5, runs: 2 });
    expect(a.byDay).toEqual([{ day: "2026-12-10", runs: 2, tokens: 5, costUsd: 5, incomplete: false }]);
    expect(a.byStage.map((s) => s.stage)).toEqual(["build"]);
    expect(a.byModel).toEqual([{ model: "m", tokens: 0, costUsd: 2 }]);
    expect(aggregate(runs).byDay.map((d) => d.day)).toEqual(["2026-12-09", "2026-12-10", "2026-12-11"]);
  });

  it("topTasks: die teuersten Aufgaben, höchstens fünf, absteigend", () => {
    const runs = Array.from({ length: 7 }, (_, i) => ({ ...e("build", { at: "2026-12-10T10:00:00.000Z", tokens: 10, costUsd: i }), taskId: `t${i}` }));
    runs.push({ ...e("review", { at: "2026-12-10T11:00:00.000Z", tokens: 5, costUsd: 10 }), taskId: "t0" });
    const top = aggregate(runs).topTasks;
    expect(top.map((t) => t.taskId)).toEqual(["t0", "t6", "t5", "t4", "t3"]);
    expect(top[0]).toEqual({ taskId: "t0", runs: 2, tokens: 15, costUsd: 10, incomplete: false });
  });
});

describe("Worker-API und Ansichten", () => {
  async function planClaim(h: Awaited<ReturnType<typeof setup>>) {
    const p = await h.project();
    const t = await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    if (!claim) throw new Error("kein Job");
    return { p, t, claim };
  }

  it("ungültige costUsd/models: 400, nichts gespeichert; gültige werden gespeichert", async () => {
    const h = await setup();
    const { t, claim } = await planClaim(h);
    const bad: unknown[] = [
      { type: "usage", costUsd: -1 },
      { type: "usage", costUsd: "1" },
      { type: "usage", models: [{ model: "x".repeat(101) }] },
      { type: "usage", models: [{ model: "" }] },
      { type: "usage", models: Array.from({ length: 21 }, (_, i) => ({ model: `m${i}` })) },
      { type: "usage", models: [{ model: "m", input: -1 }] },
      { type: "usage", models: [{ model: "m", unbekannt: 1 }] },
    ];
    for (const event of bad) expect([event, (await h.sendEvents(claim, event)).status]).toEqual([event, 400]);
    expect(await h.quine.runUsage.get(claim.run.id)).toBeUndefined();

    const ok = await h.sendEvents(claim, [usage({ tokens: 500, costUsd: 0.42, models: [{ model: "claude-sonnet-5-5", input: 400, output: 100, costUsd: 0.42 }] })]);
    expect(ok.status).toBe(200);
    expect(await h.quine.runUsage.get(claim.run.id)).toMatchObject({ taskId: t.id, stage: "plan", tokens: 500, costUsd: 0.42 });
    expect(readFileSync(join(h.dataDir, "run-usage.json"), "utf8")).toContain(claim.run.id);
  });

  it("ein Fehler beim Speichern stört den Lauf nicht", async () => {
    const h = await setup();
    const { claim } = await planClaim(h);
    vi.spyOn(h.quine.runUsage, "record").mockRejectedValue(new Error("Platte voll"));
    const r = await h.sendEvents<{ accepted: number }>(claim, [usage({ tokens: 5 }), { type: "message", text: "weiter" }]);
    expect(r.status).toBe(200);
    expect(r.json.accepted).toBe(2);
  });

  it("Lauf, Läufe der Aufgabe und Aufgabe zeigen usage bzw. die Summe; Liste bleibt unverändert", async () => {
    const h = await setup();
    const { t, claim } = await planClaim(h);
    expect(((await h.api<{ usage: unknown }>("GET", `/api/runs/${claim.run.id}`)).json).usage).toBeNull();
    expect((await h.api<{ usage?: unknown }>("GET", `/api/tasks/${t.id}`)).json.usage).toBeUndefined();
    await h.sendEvents(claim, [usage({ tokens: 500, costUsd: 0.5 })]);
    await h.sendEvents(claim, [usage({ tokens: 700 })]);
    const run = (await h.api<{ usage: { tokens: number; costUsd: number; stage: string } }>("GET", `/api/runs/${claim.run.id}`)).json;
    expect(run.usage).toMatchObject({ tokens: 700, costUsd: 0.5, stage: "plan" });
    const runs = (await h.api<Array<{ usage: unknown }>>("GET", `/api/tasks/${t.id}/runs`)).json;
    expect(runs[0]?.usage).toMatchObject({ tokens: 700 });
    const task = (await h.api<{ usage: { tokens: number; costUsd: number; incomplete: boolean; byStage: Record<string, unknown> } }>("GET", `/api/tasks/${t.id}`)).json;
    expect(task.usage).toMatchObject({ tokens: 700, costUsd: 0.5, incomplete: false });
    expect(Object.keys(task.usage.byStage)).toEqual(["plan"]);
    const list = (await h.api<Array<Record<string, unknown>>>("GET", "/api/runs")).json;
    expect("usage" in (list[0] ?? {})).toBe(false);
  });

  it("GET /api/projects/:id/usage: Übersicht, from/to, ungültige Werte 400, unbekanntes Projekt 404", async () => {
    const h = await setup();
    const { p, claim } = await planClaim(h);
    await h.sendEvents(claim, [usage({ tokens: 500, costUsd: 0.5, models: [{ model: "m", input: 500, costUsd: 0.5 }] })]);
    const day = new Date().toISOString().slice(0, 10);
    const r = await h.api<{ projectId: string; total: { costUsd: number }; byDay: Array<{ day: string }>; byStage: Array<{ stage: string }>; byModel: Array<{ model: string }> }>("GET", `/api/projects/${p.id}/usage`);
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ projectId: p.id, total: { costUsd: 0.5 }, byDay: [{ day }], byStage: [{ stage: "plan" }], byModel: [{ model: "m" }] });
    expect((await h.api<{ byDay: unknown[] }>("GET", `/api/projects/${p.id}/usage?from=${day}&to=${day}`)).json.byDay).toHaveLength(1);
    expect((await h.api<{ byDay: unknown[] }>("GET", `/api/projects/${p.id}/usage?to=2000-01-01`)).json.byDay).toHaveLength(0);
    for (const q of ["from=gestern", "to=2026-13-01", "from=2026-02-31", "from=2026-12-11&to=2026-12-01"]) {
      expect([q, (await h.api("GET", `/api/projects/${p.id}/usage?${q}`)).status]).toEqual([q, 400]);
    }
    expect((await h.api("GET", "/api/projects/gibt-es-nicht/usage")).status).toBe(404);
  });

  it("MCP get_task liefert die Summe und je Lauf usage", async () => {
    const m = await mcpSetup();
    const project = await m.h.project();
    const task = await m.h.task(project.id);
    const { claim } = await m.h.planned(task.id);
    await m.h.quine.runUsage.record(claim.run.id, { taskId: task.id, projectId: project.id, stage: "plan" }, [usage({ tokens: 9, costUsd: 0.09 })]);
    const t = await m.token(m.carol, { name: "lesen" });
    const detail = await m.call(t.token, "get_task", { taskId: task.id });
    expect(detail.body.data.task.usage).toMatchObject({ tokens: 9, costUsd: 0.09 });
    expect(detail.body.data.runs[0].usage).toMatchObject({ tokens: 9, stage: "plan" });
  });
});

describe("Zuordnung je Agent und Rolle", () => {
  const rec = (runId: string, over: Partial<RunUsageEntry> = {}): import("../src/run-usage.js").RunUsageRecord => ({ runId, taskId: "t1", projectId: "p1", stage: "build", at: "2026-12-10T10:00:00.000Z", ...over });
  const refs: Record<string, import("../src/run-usage.js").RunAgentRef> = {
    a: { projectId: "p1", role: "implementer", agentId: "dev", hash: "h1" },
    b: { projectId: "p1", role: "implementer", agentId: "dev", hash: "h2" },
    c: { projectId: "p1", role: "reviewer", agentId: "rev" },
    d: { projectId: "p2", role: "implementer", agentId: "dev", hash: "h1" }, // anderes Projekt
    e: { model: "x" } as never, // Version 1: ohne agentId
  };
  const lookup = (id: string) => refs[id];

  it("ordnet über runId zu; fremdes Projekt, fehlender Eintrag und Eintrag ohne agentId bleiben unzugeordnet", () => {
    const runs = attribute([rec("a"), rec("d"), rec("e"), rec("zz")], lookup);
    expect(runs.map((r) => r.agentId)).toEqual(["dev", undefined, undefined, undefined]);
  });

  it("je Agent mit Hash, je Rolle und unassigned", () => {
    const runs = attribute(
      [rec("a", { tokens: 10, costUsd: 0.5 }), rec("b", { tokens: 20, costUsd: 0.25 }), rec("c", { tokens: 5 }), rec("d", { tokens: 99, costUsd: 9 }), rec("zz", { tokens: 1 })],
      lookup,
    );
    const { byAgent, unassigned } = aggregateByAgent(runs);
    expect(byAgent).toEqual([
      { agentId: "dev", role: "implementer", runs: 2, tokens: 30, costUsd: 0.75, incomplete: false, byHash: { h1: { runs: 1, tokens: 10, costUsd: 0.5 }, h2: { runs: 1, tokens: 20, costUsd: 0.25 } } },
      { agentId: "rev", role: "reviewer", runs: 1, tokens: 5, incomplete: true, byHash: {} },
    ]);
    expect("costUsd" in (byAgent[1] ?? {})).toBe(false); // kein Raten
    expect(unassigned).toEqual({ runs: 2, tokens: 100, costUsd: 9, incomplete: true });
    expect(aggregateByRole(runs)).toEqual([
      { role: "implementer", runs: 2, tokens: 30, costUsd: 0.75, incomplete: false },
      { role: "reviewer", runs: 1, tokens: 5, incomplete: true },
    ]);
  });

  it("gemischte Läufe: Summe nur der bekannten Kosten, incomplete", () => {
    const runs = attribute([rec("a", { tokens: 10, costUsd: 1 }), rec("b", { tokens: 7 })], lookup);
    expect(aggregateByAgent(runs).byAgent[0]).toMatchObject({ runs: 2, tokens: 17, costUsd: 1, incomplete: true });
  });

  it("from/to wirken auf Agent und Rolle", () => {
    const runs = attribute([rec("a", { tokens: 1, at: "2026-12-01T00:00:00Z" }), rec("b", { tokens: 2, at: "2026-12-10T00:00:00Z" })], lookup);
    expect(aggregateByAgent(runs, { from: "2026-12-05" }).byAgent[0]).toMatchObject({ runs: 1, tokens: 2 });
    expect(aggregateByRole(runs, { to: "2026-12-05" })[0]).toMatchObject({ runs: 1, tokens: 1 });
  });

  it("Zeitfenster: 30 Tage einschließlich heute", () => {
    const start = windowStart(new Date("2026-12-11T10:00:00Z"));
    expect(start).toBe("2026-11-12");
    const runs = attribute([rec("a", { tokens: 1, at: "2026-11-11T23:59:59Z" }), rec("b", { tokens: 2, at: "2026-11-12T00:00:00Z" })], lookup);
    expect(aggregateByAgent(runs, { from: start }).byAgent[0]).toMatchObject({ runs: 1, tokens: 2 });
  });
});

describe("RunUsage: runIds und removeRuns", () => {
  it("entfernt Einträge, ignoriert unbekannte IDs, lässt andere stehen; Neustart liest den bereinigten Stand", async () => {
    const dir = tempDir();
    const u = make(dir);
    for (const id of ["r1", "r2", "r3"]) await u.record(id, ctx, [usage({ tokens: 1 })]);
    expect((await u.runIds()).sort()).toEqual(["r1", "r2", "r3"]);
    expect(await u.removeRuns(new Set(["r1", "nix"]))).toBe(1);
    expect(await u.removeRuns(new Set(["nix"]))).toBe(0);
    const again = make(dir);
    expect((await again.runIds()).sort()).toEqual(["r2", "r3"]);
    expect(await again.get("r1")).toBeUndefined();
    expect(await again.get("r2")).toBeDefined();
  });
});

describe("lastModelOf und modelNames", () => {
  const run = (at: string, models?: Array<{ model: string; input?: number }>) => ({ at, ...(models ? { models } : {}) });
  it("jüngster Lauf mit Modell; bei mehreren Modellen das mit den meisten Tokens", () => {
    expect(lastModelOf([run("2026-12-01T00:00:00Z", [{ model: "a", input: 1 }]), run("2026-12-05T00:00:00Z", [{ model: "b", input: 1 }, { model: "c", input: 5 }]), run("2026-12-09T00:00:00Z")])).toEqual({ model: "c", at: "2026-12-05T00:00:00Z" });
  });
  it("leer, ohne Modelle oder außerhalb des Fensters: undefined", () => {
    expect(lastModelOf([])).toBeUndefined();
    expect(lastModelOf([run("2026-12-05T00:00:00Z")])).toBeUndefined();
    expect(lastModelOf([run("2026-10-01T00:00:00Z", [{ model: "a" }])], { from: "2026-11-01" })).toBeUndefined();
  });
  it("modelNames: sortiert und eindeutig", () => {
    expect(modelNames({ models: [{ model: "b" }, { model: "a" }, { model: "b" }] })).toEqual(["a", "b"]);
    expect(modelNames({})).toEqual([]);
  });
});
