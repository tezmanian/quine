import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { setup, tempDir } from "./helpers.js";
import { WorkerMetricsStore, METRICS_INTERVAL_MS, METRICS_WINDOW_MS, pointOf, type MetricPoint } from "../src/worker-metrics.js";
import type { WorkerSettingsView } from "../src/settings.js";

const silent = { debug() {}, info() {}, warn() {}, error() {} };
const report = (over: Record<string, unknown> = {}) => ({
  workerId: "w1",
  effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" }, "agent.maxTimeoutMs": null },
  ...over,
});
const host = { cpuPercent: 42.5, memTotalBytes: 1000, memFreeBytes: 250, containers: 2 };
const disk = { entries: [{ label: "docker", freeBytes: 5, totalBytes: 100, freePercent: 5 }], accepting: false, minFreePercent: 10 };
type Metrics = { workers: Record<string, MetricPoint[]> };

describe("host in der Meldung", () => {
  it("wird gespeichert und in GET /api/settings sowie /api/workers/metrics ausgegeben", async () => {
    const h = await setup({ now: () => new Date("2026-12-12T10:00:00.000Z") });
    expect((await h.worker("/settings", report({ host, disk }))).status).toBe(200);
    const s = (await h.api<{ workers: WorkerSettingsView[] }>("GET", "/api/settings")).json;
    expect(s.workers[0]?.host).toEqual(host);
    const m = (await h.api<Metrics>("GET", "/api/workers/metrics")).json;
    expect(m.workers["w1"]).toEqual([{ at: "2026-12-12T10:00:00.000Z", cpu: 42.5, ramFreePercent: 25, disk: { docker: 5 }, containers: 2 }]);
  });

  it("ältere Worker ohne host funktionieren (kein Punkt ohne Messwerte)", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report())).status).toBe(200);
    const s = (await h.api<{ workers: WorkerSettingsView[] }>("GET", "/api/settings")).json;
    expect(s.workers[0]?.host).toBeUndefined();
    expect((await h.api<Metrics>("GET", "/api/workers/metrics")).json).toEqual({ workers: {} });
  });

  it("ungültige Werte werden abgelehnt (cpu > 100, unbekannte Felder)", async () => {
    const h = await setup();
    expect((await h.worker("/settings", report({ host: { cpuPercent: 101 } }))).status).toBe(400);
    expect((await h.worker("/settings", report({ host: { cpuPercent: 10, extra: 1 } }))).status).toBe(400);
    expect((await h.worker("/settings", report({ host: { containers: -1 } }))).status).toBe(400);
  });

  it("jede Rolle darf den Verlauf lesen", async () => {
    const { roleSetup } = await import("./roles-helpers.js");
    const r = await roleSetup();
    for (const role of ["admin", "maintainer", "member", "viewer"] as const) expect((await r.as[role]("GET", "/api/workers/metrics")).status, role).toBe(200);
  });
});

describe("WorkerMetricsStore", () => {
  const make = (dataDir: string, clock: { t: number }) => new WorkerMetricsStore({ dataDir, log: silent, now: () => new Date(clock.t) });
  const T0 = Date.parse("2026-12-12T00:00:00.000Z");

  it("höchstens ein Punkt je 5 Minuten", async () => {
    const clock = { t: T0 };
    const s = make(tempDir(), clock);
    await s.load();
    await s.record("w", { host });
    clock.t += METRICS_INTERVAL_MS - 1000;
    await s.record("w", { host });
    expect(s.history()["w"]).toHaveLength(1);
    clock.t += 1000;
    await s.record("w", { host });
    expect(s.history()["w"]).toHaveLength(2);
  });

  it("kappt nach 24 h; Worker ohne Meldung seit 24 h verschwinden", async () => {
    const clock = { t: T0 };
    const dir = tempDir();
    const s = make(dir, clock);
    await s.load();
    await s.record("alt", { host });
    await s.record("neu", { host });
    clock.t += METRICS_WINDOW_MS - 1000;
    await s.record("neu", { host });
    expect(s.history()["neu"]).toHaveLength(2);
    clock.t += 2000; // erster Punkt ist jetzt älter als 24 h
    expect(s.history()["alt"]).toBeUndefined();
    expect(s.history()["neu"]).toHaveLength(1);
    await s.record("neu", { host });
    const file = JSON.parse(readFileSync(join(dir, "worker-metrics.json"), "utf8")) as { workers: Record<string, unknown[]> };
    expect(Object.keys(file.workers)).toEqual(["neu"]);
    expect(file.workers["neu"]).toHaveLength(1); // der alte Punkt ist gekappt, ein neuer folgt erst nach 5 Minuten
  });

  it("Persistenz über Neustart; kaputte Datei gilt als leer", async () => {
    const clock = { t: T0 };
    const dir = tempDir();
    const a = make(dir, clock);
    await a.load();
    await a.record("w", { host, disk });
    const b = make(dir, clock);
    await b.load();
    expect(b.history()["w"]?.[0]).toMatchObject({ cpu: 42.5, disk: { docker: 5 } });
    writeFileSync(join(dir, "worker-metrics.json"), "{kaputt");
    const c = make(dir, clock);
    await c.load();
    expect(c.history()).toEqual({});
    await c.record("w", { host });
    expect(c.history()["w"]).toHaveLength(1);
  });

  it("pointOf: ohne Messwerte kein Punkt", () => {
    expect(pointOf({}, "x")).toBeUndefined();
    expect(pointOf({ host: { containers: 0 } }, "x")).toEqual({ at: "x", containers: 0 });
  });
});
