import { describe, expect, it } from "vitest";
import { workerUsage, workerUsageText } from "@/lib/worker-usage";

const job = { jobId: "j", runId: "r", taskId: "t", kind: "build", startedAt: "2026-01-01T00:00:00Z" };

describe("Worker-Belegung", () => {
  it("zählt erreichbare Worker und solche mit Jobs", () => {
    const usage = workerUsage([
      { reachable: true, jobs: [job] },
      { reachable: true, jobs: [] },
      { reachable: false, jobs: [job] },
    ]);
    expect(usage).toEqual({ total: 2, busy: 1 });
    expect(workerUsageText(usage)).toBe("Worker: 1 von 2 belegt");
  });

  it("Texte ohne Worker und ohne Daten", () => {
    expect(workerUsageText(workerUsage([]))).toBe("Worker: keiner gemeldet");
    expect(workerUsageText(undefined)).toBe("Worker: unbekannt");
  });
});
