import { describe, expect, it } from "vitest";
import type { SandboxProvider } from "@quine/plugin-sdk";
import { HostStats, type HostOs } from "../src/host-stats.js";

const cpu = (busy: number, idle: number) => [{ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }];
const fakeOs = (samples: ReturnType<typeof cpu>[], mem = { total: 1000, free: 250 }): HostOs => {
  let i = 0;
  return { cpus: () => samples[Math.min(i++, samples.length - 1)]!, totalmem: () => mem.total, freemem: () => mem.free };
};
const sandbox = (extra: object): SandboxProvider => extra as unknown as SandboxProvider;

describe("HostStats", () => {
  it("CPU aus der Differenz zweier Messungen; die erste hat keine", async () => {
    const stats = new HostStats({ os: fakeOs([cpu(100, 900), cpu(150, 950)]) });
    expect((await stats.sample()).cpuPercent).toBeUndefined();
    expect((await stats.sample()).cpuPercent).toBe(50);
  });

  it("RAM gesamt und frei", async () => {
    const r = await new HostStats({ os: fakeOs([cpu(1, 1)]) }).sample();
    expect(r).toMatchObject({ memTotalBytes: 1000, memFreeBytes: 250 });
  });

  it("Container: Methode des Providers, sonst Zahl der Jobs", async () => {
    const withMethod = new HostStats({ sandbox: sandbox({ containerCount: async () => 3 }), runningJobs: () => 1, os: fakeOs([cpu(1, 1)]) });
    expect((await withMethod.sample()).containers).toBe(3);
    const without = new HostStats({ sandbox: sandbox({}), runningJobs: () => 2, os: fakeOs([cpu(1, 1)]) });
    expect((await without.sample()).containers).toBe(2);
    const failing = new HostStats({ sandbox: sandbox({ containerCount: async () => Promise.reject(new Error("x")) }), runningJobs: () => 4, os: fakeOs([cpu(1, 1)]) });
    expect((await failing.sample()).containers).toBe(4);
  });

  it("Fehler werden verschluckt, das Feld fehlt", async () => {
    const broken: HostOs = {
      cpus: () => {
        throw new Error("cpu");
      },
      totalmem: () => {
        throw new Error("mem");
      },
      freemem: () => 0,
    };
    const r = await new HostStats({ os: broken, sandbox: sandbox({ containerCount: () => {
      throw new Error("docker");
    } }) }).sample();
    expect(r).toEqual({});
  });
});
