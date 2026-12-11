import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { DiskMonitor } from "../src/disk.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const usage = (freePct: number) => [{ label: "docker", freeBytes: freePct * 10, totalBytes: 1000 }];
const monitor = (opts: { min?: number; diskUsage?: () => Promise<unknown>; statfs?: () => Promise<{ bsize: number; blocks: number; bavail: number }>; now?: () => number }) =>
  new DiskMonitor({
    sandbox: { id: "x", ...(opts.diskUsage ? { diskUsage: opts.diskUsage } : {}) } as never,
    dataDir: "/data",
    minFreePercent: opts.min ?? 10,
    log: quiet,
    ...(opts.statfs ? { statfs: opts.statfs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });

describe("DiskMonitor", () => {
  it("unter der Grenze: lowSpace; genau auf der Grenze nicht", async () => {
    expect((await monitor({ diskUsage: async () => usage(9.9) }).check()).lowSpace).toBe(true);
    expect((await monitor({ diskUsage: async () => usage(10) }).check()).lowSpace).toBe(false);
    const low = await monitor({ diskUsage: async () => usage(5) }).check();
    expect(low).toMatchObject({ accepting: false, entries: [{ label: "docker", freePercent: 5 }] });
  });

  it("ein knapper Ort genügt", async () => {
    const two = async () => [...usage(50), { label: "data", freeBytes: 20, totalBytes: 1000 }];
    expect((await monitor({ diskUsage: two }).check()).lowSpace).toBe(true);
  });

  it("0 = aus, gemessen wird trotzdem", async () => {
    const s = await monitor({ min: 0, diskUsage: async () => usage(1) }).check();
    expect(s.lowSpace).toBe(false);
    expect(s.entries).toHaveLength(1);
  });

  it("Messfehler: fail open", async () => {
    const s = await monitor({
      diskUsage: async () => {
        throw new Error("x");
      },
      statfs: async () => {
        throw new Error("y");
      },
    }).check();
    expect(s).toMatchObject({ lowSpace: false, measured: false, entries: [] });
  });

  it("ohne diskUsage des Providers: statfs auf dataDir", async () => {
    const statfs = vi.fn(async () => ({ bsize: 10, blocks: 100, bavail: 5 }));
    const s = await monitor({ statfs }).check();
    expect(statfs).toHaveBeenCalledWith("/data");
    expect(s).toMatchObject({ lowSpace: true, entries: [{ label: "data", freePercent: 5 }] });
  });

  it("cached die Messung 60 s", async () => {
    let t = 0;
    const diskUsage = vi.fn(async () => usage(50));
    const m = monitor({ diskUsage, now: () => t });
    await m.check();
    t = 59_000;
    await m.check();
    expect(diskUsage).toHaveBeenCalledTimes(1);
    t = 60_000;
    await m.check();
    expect(diskUsage).toHaveBeenCalledTimes(2);
  });
});
