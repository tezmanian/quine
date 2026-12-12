import { existsSync } from "node:fs";
import { utimes } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Logger, Run, Task } from "@quine/plugin-sdk";
import { RunRetention } from "../src/run-retention.js";
import { writeZip } from "../src/skill-zip.js";
import type { RunFileKind } from "../src/run-files.js";
import { setup, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 30_000 });

const NOW = new Date("2026-12-11T12:00:00Z");
const DAY = 24 * 60 * 60_000;
const ago = (days: number): string => new Date(NOW.getTime() - days * DAY).toISOString();

function logger() {
  const warns: { msg: string; data?: unknown }[] = [];
  const infos: { msg: string; data?: unknown }[] = [];
  const log: Logger = { debug() {}, info: (msg, data) => void infos.push({ msg, data }), warn: (msg, data) => void warns.push({ msg, data }), error() {} };
  return { log, warns, infos };
}

async function env(now: () => Date = () => NOW, wrap?: (kinds: RunFileKind[]) => RunFileKind[]) {
  const h = await setup();
  const l = logger();
  const errors: unknown[] = [];
  const q = h.quine;
  const kinds: RunFileKind[] = [
    { name: "history", remove: (id) => q.history.deleteRun(id) },
    { name: "patch", remove: async (id) => { const had = (await q.patches.info(id)) !== null; await q.patches.delete(id); return had; } },
    { name: "agent", remove: (id) => q.runAgents.remove(id) },
  ];
  const retention = new RunRetention({ uow: q.uow, settings: q.settings, dataDir: h.dataDir, kinds: wrap ? wrap(kinds) : kinds, pruned: q.pruned, now, log: l.log, reportError: (e) => errors.push(e) });
  return { h, retention, errors, ...l };
}

/** Aufgabe im Zustand `status` seit `days` Tagen, mit einem Lauf samt Verlauf, Patch und Dateieintrag. */
async function withRun(h: Harness, projectId: string, status: Task["status"], days: number, runStatus: Run["status"] = "succeeded", padding = 0) {
  const t = await h.task(projectId);
  await h.quine.storage.tasks.update(t.id, { status, updatedAt: ago(days) });
  const runId = `run-${t.id}`;
  await h.quine.storage.runs.insert({ id: runId, taskId: t.id, phase: "build", agent: "x", status: runStatus });
  h.quine.history.append(runId, { type: "message", text: "x".repeat(10 + padding) } as never);
  await h.quine.history.flush(runId);
  await h.quine.patches.save(runId, new TextEncoder().encode("diff --git a b\n"));
  await h.quine.runAgents.set(runId, { model: "m" });
  return { taskId: t.id, runId };
}
const files = (h: Harness, runId: string) => ({ jsonl: existsSync(join(h.dataDir, "runs", `${runId}.jsonl`)), patch: existsSync(join(h.dataDir, "runs", runId, "changes.patch")) });

describe("RunRetention: Fristen", () => {
  it.each(["done", "cancelled", "rejected"] as const)("%s: bei 89 Tagen bleibt alles, bei 90 Tagen wird gelöscht; Lauf-Zeile bleibt, Marker gesetzt", async (status) => {
    const { h, retention, infos } = await env();
    const p = await h.project();
    const young = await withRun(h, p.id, status, 89);
    const old = await withRun(h, p.id, status, 90);
    const result = await retention.run();
    expect(result.runs).toBe(1);
    expect(files(h, young.runId)).toEqual({ jsonl: true, patch: true });
    expect(files(h, old.runId)).toEqual({ jsonl: false, patch: false });
    expect(existsSync(join(h.dataDir, "runs", old.runId))).toBe(false);
    expect(await h.quine.storage.runs.get(old.runId)).toBeDefined(); // Zeile bleibt
    expect(h.quine.runAgents.get(old.runId)).toEqual({});
    expect(h.quine.runAgents.get(young.runId)).toEqual({ model: "m" });
    expect(h.quine.pruned.get(old.runId)).toMatchObject({ reason: "retention", history: true, patch: true });
    expect(h.quine.pruned.get(young.runId)).toBeUndefined();
    expect((await h.quine.history.read(old.runId)).deleted).toBe(true);
    expect((await h.quine.history.read(young.runId)).deleted).toBe(false);
    expect(infos.some((i) => JSON.stringify(i.data).includes(old.runId))).toBe(true);
  });

  it("failed: 30 Tage Frist", async () => {
    const { h, retention } = await env();
    const p = await h.project();
    const young = await withRun(h, p.id, "failed", 29);
    const old = await withRun(h, p.id, "failed", 30);
    await retention.run();
    expect(files(h, young.runId).jsonl).toBe(true);
    expect(files(h, old.runId).jsonl).toBe(false);
  });

  it("offene Aufgaben, Aufgaben in Prüfung und Läufe queued/running/limit-paused bleiben nie", async () => {
    const { h, retention } = await env();
    const p = await h.project();
    const kept: { runId: string }[] = [];
    for (const status of ["new", "planning", "awaiting-approval", "queued", "running", "in-review"] as const) kept.push(await withRun(h, p.id, status, 400));
    for (const runStatus of ["queued", "running", "limit-paused"] as const) kept.push(await withRun(h, p.id, "done", 400, runStatus));
    const result = await retention.run();
    expect(result.runs).toBe(0);
    for (const k of kept) expect(files(h, k.runId)).toEqual({ jsonl: true, patch: true });
  });

  it("projektspezifische Fristen überschreiben die globale", async () => {
    const { h, retention } = await env();
    const a = await h.project({ name: "A" });
    const b = await h.project({ name: "B" });
    await h.quine.settings.update({ "runs.retentionDays": 10 });
    await h.quine.settings.updateProjectValues(b.id, { "runs.retentionDays": 200 });
    const inA = await withRun(h, a.id, "done", 11);
    const inB = await withRun(h, b.id, "done", 11);
    const inB2 = await withRun(h, b.id, "done", 201);
    await retention.run();
    expect(files(h, inA.runId).jsonl).toBe(false);
    expect(files(h, inB.runId).jsonl).toBe(true);
    expect(files(h, inB2.runId).jsonl).toBe(false);
  });

  it("zweiter Durchlauf ist idempotent; ein Fehler bei einem Lauf stoppt die anderen nicht", async () => {
    const { h, retention, errors } = await env(() => NOW, (kinds) => kinds.map((k) => (k.name === "patch" ? { ...k, remove: async (id: string) => { if (id.includes("boom")) throw new Error("kaputt"); return k.remove(id); } } : k)));
    const p = await h.project();
    const bad = await withRun(h, p.id, "done", 100);
    // Lauf-ID mit „boom“: eigener Lauf an derselben Aufgabe
    await h.quine.storage.runs.insert({ id: `boom-${bad.taskId}`, taskId: bad.taskId, phase: "check", agent: "x", status: "succeeded" });
    const good = await withRun(h, p.id, "done", 100);
    const first = await retention.run();
    expect(errors.length).toBeGreaterThan(0);
    expect(first.runs).toBeGreaterThanOrEqual(2);
    expect(files(h, good.runId).jsonl).toBe(false);
    errors.length = 0;
    const second = await retention.run();
    expect(second).toEqual({ runs: 0, bytes: 0 });
  });

  it("ein nach dem Lesen neu gestarteter Lauf wird nicht gelöscht", async () => {
    const { h, retention } = await env();
    const p = await h.project();
    const r = await withRun(h, p.id, "done", 100);
    const storage = h.quine.storage;
    // Lauf wird zwischen Lesen der Liste und Löschen wieder aktiv
    const original = h.quine.uow.read.runs.get.bind(h.quine.uow.read.runs);
    vi.spyOn(h.quine.uow.read.runs, "get").mockImplementation(async (id: string) => {
      await storage.runs.update(r.runId, { status: "running" });
      return original(id);
    });
    const result = await retention.run();
    expect(result.runs).toBe(0);
    expect(files(h, r.runId)).toEqual({ jsonl: true, patch: true });
  });

  it("läuft nie doppelt", async () => {
    const { h, retention } = await env();
    const p = await h.project();
    await withRun(h, p.id, "done", 100);
    const [a, b] = await Promise.all([retention.run(), retention.run()]);
    expect(a.runs + b.runs).toBe(1);
  });
});

describe("RunRetention: Obergrenze für runs/", () => {
  async function filled(limitMb: number) {
    const e = await env();
    const p = await e.h.project();
    await e.h.quine.settings.update({ "runs.maxTotalMb": limitMb, "runs.retentionDays": 3650 });
    const out = [];
    for (let i = 0; i < 3; i++) out.push(await withRun(e.h, p.id, "done", 5 + i, "succeeded", 400_000)); // je ~400 kB Verlauf
    const running = await withRun(e.h, p.id, "running", 1, "running", 400_000);
    // Alter über die Dateizeit: out[0] ist am ältesten
    const base = NOW.getTime() / 1000;
    for (const [i, r] of out.entries()) await utimes(join(e.h.dataDir, "runs", `${r.runId}.jsonl`), base - (10 - i) * 3600, base - (10 - i) * 3600);
    return { ...e, p, out, running };
  }

  it("über der Grenze: die ältesten abgeschlossenen zuerst, bis darunter; laufende bleiben; Warnung nur einmal je Tag", async () => {
    // Gesamt ≈ 1,6 MB, Grenze 1 MB → die zwei ältesten fallen weg
    const { h, retention, out, running, warns } = await filled(1);
    const result = await retention.run();
    expect(result.runs).toBe(2);
    expect(files(h, out[0]!.runId).jsonl).toBe(false);
    expect(files(h, out[1]!.runId).jsonl).toBe(false);
    expect(files(h, out[2]!.runId).jsonl).toBe(true);
    expect(files(h, running.runId).jsonl).toBe(true);
    expect(h.quine.pruned.get(out[0]!.runId)?.reason).toBe("size");
    expect(warns).toHaveLength(1);
    expect(JSON.stringify(warns[0]?.data)).toContain("limitMb");
  });

  it("reicht das Löschen nicht, bleibt der laufende Lauf, die Warnung sagt stillOver", async () => {
    const e = await filled(1);
    await e.h.quine.settings.update({ "runs.maxTotalMb": 1 });
    // Alle abgeschlossenen Läufe verschwinden lassen, die Grenze ist trotzdem nicht erreichbar → 
    const big = await withRun(e.h, e.p.id, "running", 1, "running", 1_200_000);
    const result = await e.retention.run();
    expect(result.runs).toBe(3);
    expect(files(e.h, big.runId).jsonl).toBe(true);
    expect(files(e.h, e.running.runId).jsonl).toBe(true);
    expect(JSON.stringify(e.warns.at(-1)?.data)).toContain('"stillOver":true');
  });

  it("Grenze 0 = aus", async () => {
    const { h, retention, out } = await filled(0);
    const result = await retention.run();
    expect(result.runs).toBe(0);
    for (const r of out) expect(files(h, r.runId).jsonl).toBe(true);
  });

  it("Warnung kommt am nächsten Tag wieder", async () => {
    let now = NOW;
    const e = await env(() => now);
    const p = await e.h.project();
    await e.h.quine.settings.update({ "runs.maxTotalMb": 1, "runs.retentionDays": 3650 });
    await withRun(e.h, p.id, "running", 1, "running", 1_200_000);
    await e.retention.run();
    await e.retention.run();
    expect(e.warns).toHaveLength(1);
    now = new Date(NOW.getTime() + DAY);
    await e.retention.run();
    expect(e.warns).toHaveLength(2);
  });
});

describe("RunRetention: Artefakte", () => {
  const zip = (n: number) => writeZip([{ path: "report/index.html", data: Buffer.alloc(n, 97) }]);
  const withKinds = (holder: { h?: Harness }) => (kinds: RunFileKind[]) => [...kinds, { name: "artifacts", remove: (id: string) => (holder.h as Harness).quine.artifacts.delete(id) }];

  it("werden mit dem Lauf nach der Frist gelöscht; Marker `artifacts`; Lauf-Zeile und junge Läufe bleiben", async () => {
    const holder: { h?: Harness } = {};
    const { h, retention } = await env(() => NOW, (kinds) => withKinds(holder)(kinds));
    holder.h = h;
    const p = await h.project();
    const old = await withRun(h, p.id, "done", 90);
    const young = await withRun(h, p.id, "done", 10);
    for (const r of [old, young]) await h.quine.artifacts.save(r.runId, zip(50));
    expect((await retention.run()).runs).toBe(1);
    expect(await h.quine.artifacts.list(old.runId)).toBeNull();
    expect((await h.quine.artifacts.list(young.runId))?.totalBytes).toBe(50);
    expect(h.quine.pruned.get(old.runId)).toMatchObject({ reason: "retention", history: true, patch: true, artifacts: true });
    expect(h.quine.pruned.get(young.runId)).toBeUndefined();
    const view = await h.api<{ artifacts?: unknown; artifactsDeleted?: boolean }>("GET", `/api/runs/${old.runId}`);
    expect(view.json).toMatchObject({ artifactsDeleted: true });
    expect(view.json.artifacts).toBeUndefined();
  });

  it("nur Artefakte (sonst nichts) reichen für den Marker; alter Marker ohne `artifacts` bleibt lesbar", async () => {
    const holder: { h?: Harness } = {};
    const { h, retention } = await env(() => NOW, (kinds) => withKinds(holder)(kinds));
    holder.h = h;
    const p = await h.project();
    const t = await h.task(p.id);
    await h.quine.storage.tasks.update(t.id, { status: "done", updatedAt: ago(100) });
    await h.quine.storage.runs.insert({ id: "run-nur", taskId: t.id, phase: "build", agent: "x", status: "succeeded" });
    await h.quine.artifacts.save("run-nur", zip(5));
    await retention.run();
    expect(h.quine.pruned.get("run-nur")).toMatchObject({ artifacts: true, history: false, patch: false });
    await h.quine.pruned.set("run-alt", { at: "x", reason: "retention", history: true, patch: false });
    expect(h.quine.pruned.get("run-alt")?.artifacts).toBeUndefined();
  });

  it("zählen zu runs.maxTotalMb; laufende Läufe bleiben samt Artefakten unberührt", async () => {
    const holder: { h?: Harness } = {};
    const { h, retention } = await env(() => NOW, (kinds) => withKinds(holder)(kinds));
    holder.h = h;
    const p = await h.project();
    await h.quine.settings.update({ "runs.maxTotalMb": 1, "runs.retentionDays": 3650 });
    const a = await withRun(h, p.id, "done", 5);
    const b = await withRun(h, p.id, "done", 6);
    const running = await withRun(h, p.id, "running", 1, "running");
    for (const r of [a, b, running]) await h.quine.artifacts.save(r.runId, zip(400_000)); // 1,2 MB im Ordner artifacts/
    const base = NOW.getTime() / 1000;
    await utimes(join(h.dataDir, "runs", b.runId, "artifacts", "report", "index.html"), base - 7200, base - 7200);
    await utimes(join(h.dataDir, "runs", a.runId, "artifacts", "report", "index.html"), base - 3600, base - 3600);
    await utimes(join(h.dataDir, "runs", `${b.runId}.jsonl`), base - 7200, base - 7200);
    await utimes(join(h.dataDir, "runs", `${a.runId}.jsonl`), base - 3600, base - 3600);
    for (const [r, at] of [[a, base - 3600], [b, base - 7200]] as const) await utimes(join(h.dataDir, "runs", r.runId, "changes.patch"), at, at);
    const result = await retention.run();
    expect(result.runs).toBe(1); // nur der älteste abgeschlossene (b) muss weg, dann liegt runs/ unter der Grenze
    expect(await h.quine.artifacts.list(b.runId)).toBeNull();
    expect((await h.quine.artifacts.list(running.runId))?.totalBytes).toBe(400_000);
    expect(files(h, running.runId).jsonl).toBe(true);
    expect((await h.quine.artifacts.list(a.runId))?.totalBytes).toBe(400_000);
  });
});
