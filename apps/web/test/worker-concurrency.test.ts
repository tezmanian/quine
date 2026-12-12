import { describe, expect, it } from "vitest";
import { globalRows, workerRows } from "@/lib/settings-page";
import { workerUsage } from "@/lib/worker-usage";
import { workerInfos } from "@/lib/worker-jobs";
import { parseConcurrencyInput, workerConcurrency } from "@/lib/worker-concurrency";
import type { SettingsView, WorkerSettingsReport } from "@/lib/types";
import de from "@/messages/de";
import en from "@/messages/en";
import { ctxDe, ctxEn, tDe } from "./helpers/i18n";

const report = (over: Partial<WorkerSettingsReport> = {}): WorkerSettingsReport => ({
  workerId: "labor-1",
  reportedAt: "2026-12-10T10:00:00Z",
  reachable: true,
  jobs: [],
  effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 5_400_000, source: "file" } },
  ...over,
});
const view = (workers: WorkerSettingsReport[]): SettingsView => ({
  global: { "agent.timeoutMs": { ui: null, default: 7_200_000 } },
  projects: {},
  workers,
  workerConcurrency: { ui: {}, default: 1, min: 1, max: 8 },
  registry: [{ key: "agent.timeoutMs", scope: "global", type: "int", min: 60_000, default: 7_200_000, label: "Zeitlimit", description: "", unit: "minutes", section: "worker" }],
  sections: [{ id: "worker", title: "Worker und Agent", description: "" }],
});

describe("workerConcurrency (Vorrang und Quelle)", () => {
  it("UI dieses Workers > Umgebung > Datei > Standard", () => {
    expect(workerConcurrency(report({ concurrencyUi: 5 }))).toEqual({ ui: 5, effective: 5, source: "ui" });
    expect(workerConcurrency(report({ concurrencyUi: null }))).toEqual({ ui: null, effective: 3, source: "env" });
    expect(workerConcurrency(report({ effective: { "worker.concurrency": { value: 2, source: "file" }, "agent.timeoutMs": { value: 1, source: "default" } } }))).toMatchObject({ effective: 2, source: "file" });
    expect(workerConcurrency(report({ effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 1, source: "default" } } }))).toMatchObject({ effective: 1, source: "default" });
    expect(workerConcurrency({})).toEqual({ ui: null, effective: 1, source: "default" }); // älterer Server ohne Angaben
  });
});

describe("Zeilen der Seite „Worker“", () => {
  it("Wert, Quelle und Text je Worker; Zurücksetzen nur bei UI-Wert (ui !== null)", () => {
    const rows = workerRows(view([report({ workerId: "a", concurrencyUi: 6 }), report({ workerId: "b", reportedAt: "2026-12-10T09:00:00Z" })]), ctxDe);
    expect(rows[0]?.concurrency).toMatchObject({ ui: 6, effective: 6, source: "ui", sourceText: "UI dieses Workers", min: 1, max: 8 });
    expect(rows[1]?.concurrency).toMatchObject({ ui: null, effective: 3, source: "env", sourceText: "Umgebung" });
    expect(rows[0]?.values.map((v) => v.key)).toEqual(["agent.timeoutMs"]);
  });

  it("Quellen env, file, default in beiden Sprachen", () => {
    const mk = (source: "env" | "file" | "default") => report({ effective: { "worker.concurrency": { value: 2, source }, "agent.timeoutMs": { value: 1, source: "default" } } });
    expect(workerRows(view([mk("file")]), ctxDe)[0]?.concurrency.sourceText).toBe("Datei");
    expect(workerRows(view([mk("default")]), ctxDe)[0]?.concurrency.sourceText).toBe("Standard");
    expect(workerRows(view([mk("env")]), ctxEn)[0]?.concurrency.sourceText).toBe("Environment");
  });

  it("Hinweis nur bei zufälliger Kennung", () => {
    const rows = workerRows(view([report({ workerId: "worker-1a2b3c4d" }), report({ workerId: "labor-1" })]), ctxDe);
    expect(rows.map((r) => r.concurrency.randomId).sort()).toEqual([false, true]);
  });

  it("Kapazität in Seitenleiste und Platzanzeige nutzt den wirksamen Wert", () => {
    const workers = [report({ concurrencyUi: 6 }), report({ workerId: "b" }), report({ workerId: "c", reachable: false, concurrencyUi: 8 })];
    expect(workerUsage(workers)).toMatchObject({ capacity: 9, workers: 2 });
    expect(workerInfos(ctxDe, workers, [], []).find((i) => i.workerId === "labor-1")?.capacity).toBe(6);
  });
});

describe("globale Einstellungen", () => {
  it("der Abschnitt „worker“ zeigt keine Kapazität", () => {
    expect(globalRows(view([]), "worker", ctxDe).map((r) => r.key)).toEqual(["agent.timeoutMs"]);
  });
  it("Hinweis auf /workers im Abschnitt und im Textblock zu den Workern", () => {
    expect(de.settings.group.worker.description).toContain("Seite „Worker“");
    expect(en.settings.group.worker.description).toContain("“Workers” page");
    expect(de.settings.workersDescription).toContain("gleichzeitigen Jobs");
  });
});

describe("parseConcurrencyInput", () => {
  it("1 bis 8, leer = zurücksetzen, sonst Meldung mit Bezeichnung", () => {
    expect(parseConcurrencyInput("4", tDe)).toEqual({ ok: true, value: 4 });
    expect(parseConcurrencyInput(" ", tDe)).toEqual({ ok: true, value: null });
    expect(parseConcurrencyInput("0", tDe)).toMatchObject({ ok: false, error: expect.stringContaining("mindestens 1") });
    expect(parseConcurrencyInput("9", tDe)).toMatchObject({ ok: false, error: expect.stringContaining("höchstens 8") });
    expect(parseConcurrencyInput("1.5", tDe)).toMatchObject({ ok: false });
    expect(parseConcurrencyInput("x", tDe)).toMatchObject({ ok: false });
  });
});

describe("Hilfetext der Projektseite", () => {
  it("nennt Grenze des Projekts, Unabhängigkeit und das Minimum (de und en)", () => {
    expect(de.projects.parallelRunsHelp).toMatch(/Grenze des Projekts/);
    expect(de.projects.parallelRunsHelp).toMatch(/unabhängig/);
    expect(de.projects.parallelRunsHelp).toMatch(/Minimum/);
    expect(en.projects.parallelRunsHelp).toMatch(/minimum/);
  });
  it("keine verwaisten Schlüssel settings.worker_concurrency", () => {
    expect(JSON.stringify(de)).not.toContain("worker_concurrency");
    expect(JSON.stringify(en)).not.toContain("worker_concurrency");
  });
});

describe("Obergrenze des UI-Werts", () => {
  it("begrenzt den UI-Wert auf CONCURRENCY_MAX, den Grundwert nicht", async () => {
    const { workerConcurrency } = await import("@/lib/worker-concurrency");
    expect(workerConcurrency({ concurrencyUi: 20 }).effective).toBe(8);
    expect(workerConcurrency({ concurrencyUi: 3, effective: { "worker.concurrency": { value: 1, source: "default" } } }).effective).toBe(3);
    expect(workerConcurrency({ concurrencyUi: null, effective: { "worker.concurrency": { value: 12, source: "env" } } }).effective).toBe(12);
  });
});
