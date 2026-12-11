import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { Worker } from "../src/worker.js";

const lines: string[] = [];
const log: Logger = {
  debug() {},
  info: (m) => void lines.push(`info ${m}`),
  warn: (m) => void lines.push(`warn ${m}`),
  error: (m) => void lines.push(`error ${m}`),
};
const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));

function setup(freePercent: { value: number }) {
  const claim = vi.fn(async () => undefined);
  let now = 0;
  const sandbox = { id: "fake", diskUsage: async () => [{ label: "docker", freeBytes: freePercent.value * 10, totalBytes: 1000 }] };
  const worker = new Worker({
    api: { claim } as never,
    agent: { id: "a" } as never,
    sandbox: sandbox as never,
    scm: {} as never,
    scmName: "scm",
    networkAllow: [],
    log,
    config: { concurrency: 1, pollMs: 10, pollMaxMs: 10, eventRetries: 0, eventRetryDelayMs: 0, heartbeatMs: undefined, model: undefined, effort: undefined, gitAuthorName: "q", gitAuthorEmail: "q@x", patchMaxBytes: 1, dataDir: "/data", minFreePercent: 10, orphanSweepMs: 0 },
    // Messung bei jedem Durchlauf neu: die Uhr springt weiter als der Cache
    sleep: async () => {
      now += 120_000;
      await tick(1);
    },
  });
  // Cache umgehen: eigene Uhr für den Monitor
  (worker.disk as unknown as { opts: { now: () => number } }).opts.now = () => now;
  return { worker, claim };
}

describe("Worker: Platzgrenze", () => {
  it("holt unter der Grenze nichts ab und nach Erholung wieder; loggt nur den Wechsel", async () => {
    lines.length = 0;
    const free = { value: 5 };
    const { worker, claim } = setup(free);
    const run = worker.run();
    await tick(60);
    expect(claim).not.toHaveBeenCalled();
    expect(lines.filter((l) => l.includes("Zu wenig freier Platz"))).toHaveLength(1);
    free.value = 30;
    await tick(60);
    expect(claim).toHaveBeenCalled();
    expect(lines.some((l) => l.includes("Wieder genug freier Platz"))).toBe(true);
    await worker.stop();
    await run;
  });

  it("nicht messbar: es wird abgeholt (fail open)", async () => {
    const claim = vi.fn(async () => undefined);
    const worker = new Worker({
      api: { claim } as never,
      agent: { id: "a" } as never,
      sandbox: { id: "fake", diskUsage: async () => [] } as never,
      scm: {} as never,
      scmName: "scm",
      networkAllow: [],
      log,
      config: { concurrency: 1, pollMs: 10, pollMaxMs: 10, eventRetries: 0, eventRetryDelayMs: 0, heartbeatMs: undefined, model: undefined, effort: undefined, gitAuthorName: "q", gitAuthorEmail: "q@x", patchMaxBytes: 1, dataDir: "/nonexistent-quine-dir/x", minFreePercent: 10 },
      sleep: () => tick(2),
    });
    const run = worker.run();
    await tick(60);
    expect(claim).toHaveBeenCalled();
    await worker.stop();
    await run;
  });
});
