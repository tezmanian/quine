import { describe, expect, it } from "vitest";
import { tDe } from "./helpers/i18n";
import { workerUsage, workerUsageText } from "@/lib/worker-usage";

const job = { jobId: "j", runId: "r", taskId: "t", kind: "build", startedAt: "2026-01-01T00:00:00Z" };
const eff = (n: number) => ({ "worker.concurrency": { value: n, source: "env" as const }, "agent.timeoutMs": { value: 1, source: "default" as const } });

describe("Worker-Belegung", () => {
  it("zählt Jobs gegen die Summe der Plätze erreichbarer Worker", () => {
    const usage = workerUsage([
      { reachable: true, jobs: [job, { ...job, jobId: "k" }], effective: eff(3) },
      { reachable: true, jobs: [], effective: eff(1) },
    ]);
    expect(usage).toEqual({ used: 2, capacity: 4, workers: 2 });
    expect(workerUsageText(tDe, usage)).toBe("Worker: 2 von 4 Plätzen belegt");
  });

  it("nicht erreichbare Worker zählen weder Jobs noch Plätze", () => {
    const usage = workerUsage([
      { reachable: true, jobs: [job], effective: eff(2) },
      { reachable: false, jobs: [job], effective: eff(8) },
    ]);
    expect(usage).toEqual({ used: 1, capacity: 2, workers: 1 });
  });

  it("ohne gemeldeten Wert gilt ein Platz", () => {
    const usage = workerUsage([{ reachable: true, jobs: [], effective: {} as never }]);
    expect(usage.capacity).toBe(1);
  });

  it("Texte ohne Worker und ohne Daten", () => {
    expect(workerUsageText(tDe, workerUsage([]))).toBe("Worker: keiner gemeldet");
    expect(workerUsageText(tDe, workerUsage([{ reachable: false, jobs: [], effective: eff(2) }]))).toBe("Worker: keiner gemeldet");
    expect(workerUsageText(tDe, undefined)).toBe("Worker: unbekannt");
  });
});
