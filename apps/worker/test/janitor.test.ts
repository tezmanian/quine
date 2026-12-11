import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { SandboxJanitor, SandboxRegistry, destroyWithRetry, idCreatedAt, type JanitorSandbox } from "../src/janitor.js";

const NOW = Date.parse("2026-12-11T12:00:00Z");
/** UUID v7 mit dem Zeitpunkt `at` (ms) */
const v7 = (at: number, n: number): string => {
  const hex = at.toString(16).padStart(12, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-${n.toString(16).padStart(12, "0")}`;
};
const OLD1 = v7(NOW - 3 * 3600_000, 1);
const OLD2 = v7(NOW - 2 * 3600_000, 2);
const YOUNG = v7(NOW - 60_000, 3);

function logger() {
  const lines: { level: string; msg: string; data?: unknown }[] = [];
  const log: Logger = {
    debug: (msg, data) => void lines.push({ level: "debug", msg, data }),
    info: (msg, data) => void lines.push({ level: "info", msg, data }),
    warn: (msg, data) => void lines.push({ level: "warn", msg, data }),
    error: (msg, data) => void lines.push({ level: "error", msg, data }),
  };
  return { log, lines };
}

function fakeSandbox(ids: string[], failing: Set<string> = new Set()) {
  const destroyed: string[] = [];
  const sandbox = {
    id: "fake",
    list: vi.fn(async () => [...ids]),
    destroy: vi.fn(async (id: string) => {
      if (failing.has(id)) throw new Error("kaputt");
      destroyed.push(id);
    }),
    pruneOldImages: vi.fn(async () => []),
  } as unknown as JanitorSandbox;
  return { sandbox, destroyed };
}

describe("idCreatedAt", () => {
  it("liest die Zeit aus UUID v7, andere IDs haben keine", () => {
    expect(idCreatedAt(v7(NOW, 1))).toBe(NOW);
    expect(idCreatedAt("00000000-0000-4000-8000-000000000001")).toBeUndefined();
  });
});

describe("SandboxJanitor", () => {
  it("entfernt Waisen, nicht die Sandbox eines laufenden Jobs, nicht zu junge; zählt und loggt", async () => {
    const { sandbox, destroyed } = fakeSandbox([OLD1, OLD2, YOUNG]);
    const registry = new SandboxRegistry();
    registry.ids.add(OLD2);
    const { log, lines } = logger();
    const janitor = new SandboxJanitor({ sandbox, registry, log, intervalMs: 0, now: () => NOW });
    expect(await janitor.sweep()).toEqual([OLD1]);
    expect(destroyed).toEqual([OLD1]);
    expect(janitor.stats).toEqual({ removedTotal: 1, failedTotal: 0, lastSweepAt: new Date(NOW).toISOString() });
    expect(lines.find((l) => l.level === "warn")?.data).toEqual({ anzahl: 1 });
    expect(sandbox.pruneOldImages).toHaveBeenCalled();
  });

  it("zählt Fehler und macht weiter", async () => {
    const { sandbox, destroyed } = fakeSandbox([OLD1, OLD2], new Set([OLD1]));
    const janitor = new SandboxJanitor({ sandbox, registry: new SandboxRegistry(), log: logger().log, intervalMs: 0, now: () => NOW });
    await janitor.sweep();
    expect(destroyed).toEqual([OLD2]);
    expect(janitor.stats).toMatchObject({ removedTotal: 1, failedTotal: 1 });
  });

  it("fasst nichts an, solange eine Sandbox angelegt wird", async () => {
    const { sandbox, destroyed } = fakeSandbox([OLD1]);
    const registry = new SandboxRegistry();
    let finish!: () => void;
    const creating = registry.track(() => new Promise<{ id: string }>((resolve) => (finish = () => resolve({ id: v7(NOW, 9) }))));
    const janitor = new SandboxJanitor({ sandbox, registry, log: logger().log, intervalMs: 0, now: () => NOW });
    expect(await janitor.sweep()).toEqual([]);
    expect(destroyed).toEqual([]);
    finish();
    await creating;
    expect(registry.ids.size).toBe(1);
    expect(await janitor.sweep()).toEqual([OLD1]);
  });

  it("läuft nie parallel zu sich selbst", async () => {
    const { sandbox } = fakeSandbox([OLD1]);
    let release!: () => void;
    (sandbox.list as ReturnType<typeof vi.fn>).mockImplementation(() => new Promise<string[]>((resolve) => (release = () => resolve([]))));
    const janitor = new SandboxJanitor({ sandbox, registry: new SandboxRegistry(), log: logger().log, intervalMs: 0, now: () => NOW });
    const a = janitor.sweep();
    const b = janitor.sweep();
    expect(a).toBe(b);
    release();
    await a;
    expect(sandbox.list).toHaveBeenCalledTimes(1);
  });

  describe("Intervall", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("läuft alle 60 min, 0 schaltet aus, stop beendet", async () => {
      const { sandbox } = fakeSandbox([]);
      const janitor = new SandboxJanitor({ sandbox, registry: new SandboxRegistry(), log: logger().log, intervalMs: 60 * 60_000 });
      janitor.start();
      await vi.advanceTimersByTimeAsync(59 * 60_000);
      expect(sandbox.list).toHaveBeenCalledTimes(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sandbox.list).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(sandbox.list).toHaveBeenCalledTimes(2);
      janitor.stop();
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000);
      expect(sandbox.list).toHaveBeenCalledTimes(2);

      const off = fakeSandbox([]);
      const idle = new SandboxJanitor({ sandbox: off.sandbox, registry: new SandboxRegistry(), log: logger().log, intervalMs: 0 });
      idle.start();
      await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
      expect(off.sandbox.list).not.toHaveBeenCalled();
    });
  });
});

describe("destroyWithRetry", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("wiederholt einen Fehler nach 5 min genau einmal", async () => {
    const destroy = vi.fn(async () => {
      throw new Error("kaputt");
    });
    const { log, lines } = logger();
    const timers = new Set<NodeJS.Timeout>();
    expect(await destroyWithRetry({ destroy } as never, "x", log, undefined, timers)).toBe(false);
    expect(destroy).toHaveBeenCalledTimes(1);
    expect(timers.size).toBe(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(destroy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(timers.size).toBe(0);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(destroy).toHaveBeenCalledTimes(2);
    expect(lines.filter((l) => l.level === "error")).toHaveLength(1);
  });

  it("kein zweiter Versuch bei Erfolg; dispose löscht geplante Versuche", async () => {
    const ok = vi.fn(async () => undefined);
    expect(await destroyWithRetry({ destroy: ok } as never, "x", logger().log)).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ok).toHaveBeenCalledTimes(1);

    const bad = vi.fn(async () => {
      throw new Error("kaputt");
    });
    const registry = new SandboxRegistry();
    await destroyWithRetry({ destroy: bad } as never, "y", logger().log, undefined, registry.timers);
    registry.dispose();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(bad).toHaveBeenCalledTimes(1);
  });
});
