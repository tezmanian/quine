import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger, Run, Task } from "@quine/plugin-sdk";
import { RunStatePruner, selectRunsToPrune, type RunInfo, type RunStateFile } from "../src/run-state-prune.js";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const NOW = new Date("2026-12-11T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();

describe("selectRunsToPrune", () => {
  type T = { archived: boolean; updatedAt: string } | undefined;
  const select = (runs: Record<string, RunInfo>, tasks: Record<string, T>, maxEntries = 100, runIds = Object.keys(runs)) =>
    selectRunsToPrune({ runIds, runs: new Map(Object.entries(runs)), taskArchived: (id) => tasks[id], now: NOW, maxEntries, retentionDays: 90 });
  const done = (taskId: string, startedAt?: string): RunInfo => ({ taskId, status: "succeeded", startedAt });

  it("Obergrenze: N+k Einträge, die k ältesten fallen weg", () => {
    const runs: Record<string, RunInfo> = {};
    for (let i = 0; i < 5; i++) runs[`r${i}`] = done("t", ago(5 - i));
    const drop = select(runs, { t: { archived: false, updatedAt: ago(1) } }, 3);
    expect([...drop].sort()).toEqual(["r0", "r1"]);
  });

  it("archiviert und älter als 90 Tage entfällt, jünger bleibt, nicht archiviert bleibt", () => {
    const drop = select(
      { old: done("a"), young: done("b"), live: done("c") },
      { a: { archived: true, updatedAt: ago(91) }, b: { archived: true, updatedAt: ago(89) }, c: { archived: false, updatedAt: ago(400) } },
    );
    expect([...drop]).toEqual(["old"]);
  });

  it("Lauf ohne Datenbankzeile oder ohne Aufgabe entfällt", () => {
    const drop = select({ r1: done("gone") }, {}, 100, ["r1", "ghost"]);
    expect([...drop].sort()).toEqual(["ghost", "r1"]);
  });

  it.each(["queued", "running", "limit-paused"] as const)("%s bleibt immer (auch archiviert, über N)", (status) => {
    const runs: Record<string, RunInfo> = { busy: { taskId: "a", status }, x: done("b", ago(1)), y: done("b", ago(2)) };
    const drop = select(runs, { a: { archived: true, updatedAt: ago(500) }, b: { archived: false, updatedAt: ago(1) } }, 1);
    expect([...drop]).toEqual(["y"]);
  });
});

function logger() {
  const infos: { msg: string; data?: unknown }[] = [];
  const warns: string[] = [];
  const log: Logger = { debug() {}, info: (msg, data) => void infos.push({ msg, data }), warn: (m) => void warns.push(m), error() {} };
  return { log, infos, warns };
}

async function withRun(h: Harness, projectId: string, status: Task["status"], days: number, runStatus: Run["status"] = "succeeded") {
  const t = await h.task(projectId);
  await h.quine.storage.tasks.update(t.id, { status, updatedAt: ago(days) });
  const runId = `run-${t.id}`;
  await h.quine.storage.runs.insert({ id: runId, taskId: t.id, phase: "build", agent: "x", status: runStatus });
  await h.quine.runAgents.set(runId, { model: "m" });
  await h.quine.runUsage.record(runId, { taskId: t.id, projectId, stage: "build" }, [{ type: "usage", tokens: 5, costUsd: 0.1 }]);
  return runId;
}

function pruner(h: Harness, now: () => Date, files?: RunStateFile[], extra: { intervalMs?: number } = {}) {
  const q = h.quine;
  const l = logger();
  const errors: unknown[] = [];
  const p = new RunStatePruner({
    files: files ?? [
      { name: "run-agent.json", runIds: () => q.runAgents.runIds(), removeRuns: (ids) => q.runAgents.removeRuns(ids) },
      { name: "run-usage.json", runIds: () => q.runUsage.runIds(), removeRuns: (ids) => q.runUsage.removeRuns(ids) },
    ],
    uow: q.uow,
    settings: q.settings,
    manual: (id) => q.taskArchive.get(id),
    now,
    log: l.log,
    reportError: (e) => errors.push(e),
    ...extra,
  });
  return { p, errors, ...l };
}

describe("RunStatePruner", () => {
  it("räumt beide Dateien in einem Durchlauf; laufende Läufe bleiben", async () => {
    const h = await setup();
    const p = await h.project();
    const old = await withRun(h, p.id, "done", 100);
    const young = await withRun(h, p.id, "done", 10);
    const busy = await withRun(h, p.id, "done", 200, "running");
    const { p: pr, infos } = pruner(h, () => NOW);
    expect(await pr.run()).toEqual({ "run-agent.json": 1, "run-usage.json": 1 });
    expect(h.quine.runAgents.runIds().sort()).toEqual([busy, young].sort());
    expect((await h.quine.runUsage.runIds()).sort()).toEqual([busy, young].sort());
    expect(infos.filter((i) => i.msg === "Lauf-Einträge bereinigt")).toHaveLength(2);
  });

  it("Lauf ohne Datenbankzeile wird entfernt", async () => {
    const h = await setup();
    await h.quine.runAgents.set("ghost", { model: "m" });
    const { p } = pruner(h, () => NOW);
    await p.run();
    expect(h.quine.runAgents.runIds()).toEqual([]);
  });

  it("handarchivierte Aufgabe zählt", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", "/api/settings", { "board.archiveAfterDays": 365 });
    const runId = await withRun(h, p.id, "done", 100);
    const taskId = runId.slice(4);
    await h.quine.taskArchive.archive(taskId, "me", "done");
    await pruner(h, () => NOW).p.run();
    expect(h.quine.runAgents.runIds()).toEqual([]);
  });

  it("schreibt nichts, wenn nichts entfällt", async () => {
    const h = await setup();
    const p = await h.project();
    await withRun(h, p.id, "done", 10);
    const file = join(h.dataDir, "run-agent.json");
    const before = readFileSync(file, "utf8");
    const spy = vi.spyOn(h.quine.runAgents, "removeRuns");
    expect(await pruner(h, () => NOW).p.run()).toEqual({ "run-agent.json": 0, "run-usage.json": 0 });
    expect(spy).not.toHaveBeenCalled();
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("läuft nie doppelt und höchstens einmal je Intervall", async () => {
    const h = await setup();
    let now = NOW;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const slow: RunStateFile = { name: "slow", runIds: async () => { calls++; await gate; return []; }, removeRuns: async () => 0 };
    const { p } = pruner(h, () => now, [slow]);
    const first = p.run();
    expect(await p.run()).toBeUndefined();
    release();
    await first;
    now = new Date(NOW.getTime() + DAY - 1);
    expect(await p.run()).toBeUndefined();
    now = new Date(NOW.getTime() + DAY);
    expect(await p.run()).toEqual({ slow: 0 });
    expect(calls).toBe(2);
  });

  it("Fehler einer Datei hält die andere nicht auf", async () => {
    const h = await setup();
    const p = await h.project();
    const old = await withRun(h, p.id, "done", 100);
    const q = h.quine;
    const broken: RunStateFile = { name: "broken", runIds: () => [old], removeRuns: async () => { throw new Error("kaputt"); } };
    const good: RunStateFile = { name: "good", runIds: () => q.runAgents.runIds(), removeRuns: (ids) => q.runAgents.removeRuns(ids) };
    const { p: pr, errors, warns } = pruner(h, () => NOW, [broken, good]);
    expect(await pr.run()).toEqual({ good: 1 });
    expect(q.runAgents.runIds()).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(warns).toHaveLength(1);
  });

  it("Lauf, der erst nach dem Lesen der IDs entsteht, bleibt", async () => {
    const h = await setup();
    const q = h.quine;
    const hooked: RunStateFile = {
      name: "agent",
      runIds: () => {
        const ids = q.runAgents.runIds();
        // nach dem Lesen der IDs entsteht ein Eintrag; die Datenbankzeile fehlt noch/auch
        void q.runAgents.set("fresh", { model: "m" });
        return ids;
      },
      removeRuns: (ids) => q.runAgents.removeRuns(ids),
    };
    await pruner(h, () => NOW, [hooked]).p.run();
    await q.runAgents.set("noop", {});
    expect(q.runAgents.runIds()).toContain("fresh");
  });
});
