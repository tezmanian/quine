import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { NetworkError, type SettingsReply } from "../src/api.js";
import { loadWorkerConfig } from "../src/config.js";
import { buildSha } from "../src/build-sha.js";
import { DEFAULT_SKILL_INVOKE, WorkerSettings, fixedSettings, parsePrompts, parseSkillInvoke, type SettingsBase } from "../src/settings.js";

const base: SettingsBase = {
  concurrency: { value: 2, source: "env" },
  timeoutMs: { value: 7_200_000, source: "default" },
  maxTimeoutMs: 14_400_000,
};

function setup(replies: (SettingsReply | Error)[]) {
  const calls: { workerId: string; effective: unknown }[] = [];
  const warnings: string[] = [];
  const log: Logger = { debug() {}, info() {}, error() {}, warn: (m) => void warnings.push(m) };
  let index = 0;
  const api = {
    settings: async (workerId: string, effective: unknown) => {
      calls.push({ workerId, effective });
      const next = replies[Math.min(index++, replies.length - 1)] ?? {};
      if (next instanceof Error) throw next;
      return next;
    },
  };
  const settings = new WorkerSettings({ api: api as never, base, log });
  return { settings, calls, warnings };
}

describe("WorkerSettings", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("ohne UI-Werte gelten Umgebung/Datei bzw. Standard", () => {
    const { settings } = setup([{ values: {} }]);
    expect(settings.concurrency).toBe(2);
    expect(settings.timeoutMs).toBe(7_200_000);
    expect(settings.snapshotIntervalMs("p1")).toBe(600_000);
  });

  it("UI-Werte haben Vorrang; null setzt zurück", async () => {
    const { settings } = setup([
      { values: { "worker.concurrency": 5, "agent.timeoutMs": 60_000, "snapshot.intervalMs": 0 }, projects: { p1: { "snapshot.intervalMs": 30_000 } } },
      { values: { "worker.concurrency": null, "agent.timeoutMs": null, "snapshot.intervalMs": null } },
    ]);
    await settings.refresh();
    expect([settings.concurrency, settings.timeoutMs]).toEqual([5, 60_000]);
    expect(settings.snapshotIntervalMs("p1")).toBe(30_000);
    expect(settings.snapshotIntervalMs("p2")).toBe(0);
    await settings.refresh();
    expect([settings.concurrency, settings.timeoutMs]).toEqual([2, 7_200_000]);
  });

  it("snapshotIntervalMs: Projektwert vor globalem Wert vor Standard (ein Projektwert 0 schaltet nur dieses Projekt aus)", async () => {
    const { settings } = setup([
      { values: { "snapshot.intervalMs": 120_000 }, projects: { aus: { "snapshot.intervalMs": 0 }, kurz: { "snapshot.intervalMs": 5_000 } } },
      { values: {}, projects: { kurz: { "snapshot.intervalMs": 5_000 } } },
    ]);
    expect(settings.snapshotIntervalMs("kurz")).toBe(600_000); // Standard, bevor etwas gelesen wurde
    await settings.refresh();
    expect(settings.snapshotIntervalMs("kurz")).toBe(5_000); // Projekt
    expect(settings.snapshotIntervalMs("aus")).toBe(0); // Projekt, auch 0
    expect(settings.snapshotIntervalMs("anderes")).toBe(120_000); // global
    await settings.refresh();
    expect(settings.snapshotIntervalMs("anderes")).toBe(600_000); // zurück auf den Standard
    expect(settings.snapshotIntervalMs("kurz")).toBe(5_000);
  });

  it("secretPatternMode: je Projekt, Standard block, ungültiger Wert → block (fail closed)", async () => {
    const { settings } = setup([
      { values: {}, projects: { warn: { "secrets.patterns": "warn" }, aus: { "secrets.patterns": "off" }, kaputt: { "secrets.patterns": "egal" }, zahl: { "secrets.patterns": 1 } } },
      { values: {}, projects: {} },
    ]);
    expect(settings.secretPatternMode("warn")).toBe("block"); // vor der ersten Antwort: Standard
    await settings.refresh();
    expect(settings.secretPatternMode("warn")).toBe("warn");
    expect(settings.secretPatternMode("aus")).toBe("off");
    expect(settings.secretPatternMode("kaputt")).toBe("block");
    expect(settings.secretPatternMode("zahl")).toBe("block");
    expect(settings.secretPatternMode("unbekannt")).toBe("block");
    await settings.refresh();
    expect(settings.secretPatternMode("warn")).toBe("block"); // zurückgesetzt
  });

  it("reviewTests: je Projekt, Standard off, ungültige Werte → Standard", async () => {
    const { settings } = setup([
      { values: {}, projects: { a: { "review.runTests": "changed", "review.testTimeoutMinutes": 3 }, b: { "review.runTests": "custom", "review.testCommand": "pytest -q" }, c: { "review.runTests": "custom" }, d: { "review.runTests": "x" } } },
    ]);
    expect(settings.reviewTests("a")).toEqual({ mode: "off", command: "", timeoutMs: 600_000 }); // vor der ersten Antwort
    await settings.refresh();
    expect(settings.reviewTests("a")).toEqual({ mode: "changed", command: "", timeoutMs: 180_000 });
    expect(settings.reviewTests("b")).toMatchObject({ mode: "custom", command: "pytest -q" });
    expect(settings.reviewTests("c").mode).toBe("off");
    expect(settings.reviewTests("d").mode).toBe("off");
    expect(settings.reviewTests("unbekannt").mode).toBe("off");
  });

  it("ignoriert Schlüssel, die er nicht kennt (z. B. den Schalter deps.planEarly des Servers)", async () => {
    const { settings } = setup([{ values: { "worker.concurrency": 4 }, projects: { p1: { "deps.planEarly": true, "snapshot.intervalMs": 5_000 }, p2: { "deps.planEarly": true } } as never }]);
    await settings.refresh();
    expect(settings.concurrency).toBe(4);
    expect(settings.snapshotIntervalMs("p1")).toBe(5_000);
    expect(settings.snapshotIntervalMs("p2")).toBe(600_000);
  });

  it("fixedSettings: Sicherung aus (0), außer es wird ein Abstand übergeben", () => {
    expect(fixedSettings(2).snapshotIntervalMs("p")).toBe(0);
    expect(fixedSettings(2, 1000, 30_000).snapshotIntervalMs("p")).toBe(30_000);
  });

  it("meldet die wirksamen Werte samt Quelle und Obergrenze", async () => {
    const { settings, calls } = setup([{ values: {} }]);
    await settings.refresh();
    expect(calls[0]?.effective).toEqual({
      "worker.concurrency": { value: 2, source: "env" },
      "agent.timeoutMs": { value: 7_200_000, source: "default" },
      "agent.maxTimeoutMs": 14_400_000,
    });
  });

  it("sendet die laufenden Jobs aus dem Lieferanten mit; ohne Lieferant bleibt die Meldung wie bisher", async () => {
    const jobs = [{ jobId: "j1", runId: "r1", taskId: "t1", kind: "build", startedAt: "2026-12-07T10:00:00.000Z" }];
    const seen: unknown[] = [];
    const log: Logger = { debug() {}, info() {}, error() {}, warn() {} };
    const api = { settings: async (_id: string, _e: unknown, j?: unknown) => (seen.push(j), {}) };
    let current = jobs;
    const withJobs = new WorkerSettings({ api: api as never, base, log, running: () => current });
    await withJobs.refresh();
    current = [];
    await withJobs.refresh();
    const without = new WorkerSettings({ api: api as never, base, log });
    await without.refresh();
    expect(seen).toEqual([jobs, [], undefined]);
  });

  it("fragt alle 60 Sekunden", async () => {
    const { settings, calls } = setup([{ values: {} }]);
    settings.start();
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(calls).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(3);
    settings.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(calls).toHaveLength(3);
  });

  it("gleichzeitige Aufrufe teilen sich eine Anfrage", async () => {
    const { settings, calls } = setup([{ values: {} }]);
    await Promise.all([settings.refresh(), settings.refresh(), settings.refresh()]);
    expect(calls).toHaveLength(1);
    await settings.refresh();
    expect(calls).toHaveLength(2);
  });

  it("Fehler: letzter Stand bleibt, Warnung nur einmal je Störung", async () => {
    const { settings, warnings } = setup([{ values: { "worker.concurrency": 4 } }, new NetworkError("weg"), new NetworkError("weg")]);
    await settings.refresh();
    expect(settings.concurrency).toBe(4);
    await settings.refresh();
    await settings.refresh();
    expect(settings.concurrency).toBe(4);
    expect(warnings).toHaveLength(1);
  });

  it("Fehler vor der ersten Antwort: Startwerte", async () => {
    const { settings } = setup([new NetworkError("weg")]);
    await settings.refresh();
    expect(settings.concurrency).toBe(2);
  });

  it("ungültige Werte der Antwort werden ignoriert", async () => {
    const { settings } = setup([{ values: { "worker.concurrency": 0, "agent.timeoutMs": -5 } as never }]);
    await settings.refresh();
    expect([settings.concurrency, settings.timeoutMs]).toEqual([2, 7_200_000]);
  });
});

describe("WorkerSettings: checks.* (Prüfungen vor dem Push)", () => {
  it("ohne Werte gilt der Standard: agent, kein Befehl, 1 Runde, 20 min", () => {
    const { settings } = setup([{ values: {} }]);
    expect(settings.checks("p1")).toEqual({ mode: "agent", command: "", maxRounds: 1, timeoutMs: 20 * 60_000 });
    expect(fixedSettings(1).checks("p1").mode).toBe("agent");
  });

  it("übernimmt die Projektwerte (Minuten werden zu ms)", async () => {
    const { settings } = setup([{ values: {}, projects: { p1: { "checks.mode": "enforce", "checks.command": "pnpm test", "checks.maxRounds": 3, "checks.timeoutMinutes": 120 } } }]);
    await settings.refresh();
    expect(settings.checks("p1")).toEqual({ mode: "enforce", command: "pnpm test", maxRounds: 3, timeoutMs: 120 * 60_000 });
    expect(settings.checks("p2").mode).toBe("agent");
  });

  it("ungültige Werte → Standard; ungültiger Modus → agent; Grenzen", async () => {
    const { settings } = setup([
      {
        values: {},
        projects: {
          p1: { "checks.mode": "streng", "checks.command": "x".repeat(1001), "checks.maxRounds": 4, "checks.timeoutMinutes": 121 },
          p2: { "checks.mode": "off", "checks.maxRounds": -1, "checks.timeoutMinutes": 0 },
          p3: { "checks.maxRounds": 0, "checks.timeoutMinutes": 1, "checks.command": "x".repeat(1000), "checks.mode": 5 },
        },
      },
    ]);
    await settings.refresh();
    expect(settings.checks("p1")).toEqual({ mode: "agent", command: "", maxRounds: 1, timeoutMs: 20 * 60_000 });
    expect(settings.checks("p2")).toEqual({ mode: "off", command: "", maxRounds: 1, timeoutMs: 20 * 60_000 });
    expect(settings.checks("p3")).toEqual({ mode: "agent", command: "x".repeat(1000), maxRounds: 0, timeoutMs: 60_000 });
  });
});

describe("WorkerSettings: sandbox.* (Vorbereitung der Sandbox)", () => {
  it("ohne Werte: kein Befehl, 10 min; fixedSettings ebenso", () => {
    const { settings } = setup([{ values: {} }]);
    expect(settings.setup("p1")).toEqual({ command: "", timeoutMs: 10 * 60_000, phases: ["plan", "build"] });
    expect(fixedSettings(1).setup("p1").command).toBe("");
  });

  it("übernimmt Projektwerte aus POST /worker/settings; ungültige Werte werden zum Standard", async () => {
    const { settings } = setup([{ values: {}, projects: { p1: { "sandbox.setupCommand": "pnpm install --frozen-lockfile", "sandbox.setupTimeoutMinutes": 30 }, p2: { "sandbox.setupCommand": "x".repeat(1001), "sandbox.setupTimeoutMinutes": 121 } } }]);
    await settings.refresh();
    expect(settings.setup("p1")).toEqual({ command: "pnpm install --frozen-lockfile", timeoutMs: 30 * 60_000, phases: ["plan", "build"] });
    expect(settings.setup("p2")).toEqual({ command: "", timeoutMs: 10 * 60_000, phases: ["plan", "build"] });
    expect(settings.setup("p3").command).toBe("");
  });
});

describe("WorkerSettings: prompts.* (Entscheidung 0029, Baustein A)", () => {
  it("parsePrompts: nur Texte bis 8000 Zeichen, sonst leer", () => {
    expect(parsePrompts({})).toEqual({ planner: "", "plan-critic": "", implementer: "", reviewer: "" });
    expect(parsePrompts({ "prompts.planner": "a", "prompts.implementer": "x".repeat(8000), "prompts.reviewer": "x".repeat(8001) })).toEqual({ planner: "a", "plan-critic": "", implementer: "x".repeat(8000), reviewer: "" });
    expect(parsePrompts({ "prompts.planner": 5, "prompts.implementer": null, "prompts.reviewer": ["x"] })).toEqual({ planner: "", "plan-critic": "", implementer: "", reviewer: "" });
  });

  it("ohne Werte leer (auch bei fixedSettings)", () => {
    const { settings } = setup([{ values: {} }]);
    expect(settings.prompts("p1")).toEqual({ planner: "", "plan-critic": "", implementer: "", reviewer: "" });
    expect(fixedSettings(1).prompts("p1").planner).toBe("");
  });

  it("übernimmt Projektwerte aus POST /worker/settings; ungültige oder zu lange Werte werden ignoriert", async () => {
    const { settings } = setup([{ values: {}, projects: { p1: { "prompts.planner": "Plane klein.", "prompts.reviewer": "Achte auf Tests.", "snapshot.intervalMs": 5000 }, p2: { "prompts.implementer": "x".repeat(8001), "prompts.planner": 3 } } }]);
    await settings.refresh();
    expect(settings.prompts("p1")).toEqual({ planner: "Plane klein.", "plan-critic": "", implementer: "", reviewer: "Achte auf Tests." });
    expect(settings.prompts("p2")).toEqual({ planner: "", "plan-critic": "", implementer: "", reviewer: "" });
    expect(settings.prompts("p3").implementer).toBe("");
  });
});

describe("Selbsttest des Sandbox-Netzes", () => {
  beforeEach(() => vi.useRealTimers());
  const result = (checkedAt: string) => ({ checkedAt, ok: false, npmAllowed: true, hosts: [{ host: "registry.npmjs.org", ok: false, reason: "not-public" as const }] });

  function withNet(replies: SettingsReply[], selfTest: () => Promise<ReturnType<typeof result>>, gapMs = 0) {
    const reports: unknown[] = [];
    let i = 0;
    const log: Logger = { debug() {}, info() {}, error() {}, warn() {} };
    const api = {
      settings: async (_id: string, _eff: unknown, _jobs: unknown, net: unknown) => {
        reports.push(net);
        return replies[Math.min(i++, replies.length - 1)] ?? {};
      },
    };
    const settings = new WorkerSettings({ api: api as never, base, log, selfTest, selfTestMinGapMs: gapMs });
    return { settings, reports };
  }

  it("das Ergebnis geht mit der Meldung an den Server (Feld sandboxNet)", async () => {
    const { settings, reports } = withNet([{}], async () => result("2026-12-10T10:00:00.000Z"));
    await settings.refresh();
    expect(reports[0]).toBeUndefined(); // noch kein Ergebnis
    await settings.runSelfTest(true);
    expect(reports.at(-1)).toEqual(result("2026-12-10T10:00:00.000Z"));
    expect(settings.sandboxNet?.hosts[0]?.reason).toBe("not-public");
  });

  it("erneut bei neuerem selfTestRequestedAt, nicht bei älterem, nie doppelt", async () => {
    let runs = 0;
    const { settings } = withNet(
      [{ selfTestRequestedAt: "2020-01-01T00:00:00.000Z" }, { selfTestRequestedAt: "2020-01-01T00:00:00.000Z" }, { selfTestRequestedAt: "2020-01-01T00:00:00.000Z" }, { selfTestRequestedAt: "2999-01-01T00:00:00.000Z" }],
      async () => {
        runs++;
        await new Promise((r) => setTimeout(r, 10));
        return result(new Date().toISOString());
      },
    );
    await settings.refresh(); // neue Anforderung, noch kein Ergebnis -> Test läuft
    await new Promise((r) => setTimeout(r, 60));
    expect(runs).toBe(1);
    await settings.refresh(); // dieselbe Anforderung -> kein neuer Test
    await new Promise((r) => setTimeout(r, 60));
    expect(runs).toBe(1);
    const a = settings.refresh(); // Anforderung neuer -> genau ein weiterer Test
    await new Promise((r) => setTimeout(r, 60));
    await a;
    expect(runs).toBe(2);
  });

  it("Anforderung im Mindestabstand wird nachgeholt, genau einmal", async () => {
    let runs = 0;
    const { settings } = withNet([{ selfTestRequestedAt: "2999-01-01T00:00:00.000Z" }], async () => {
      runs++;
      return result("2026-12-10T10:00:00.000Z"); // checkedAt vor requested (Uhrzeitabweichung)
    }, 200);
    await settings.runSelfTest(true);
    expect(runs).toBe(1); // Anforderung im Abstand: noch offen
    await settings.refresh();
    expect(runs).toBe(1);
    await new Promise((r) => setTimeout(r, 250));
    await settings.refresh();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(2);
    await new Promise((r) => setTimeout(r, 250));
    await settings.refresh();
    await settings.refresh();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(2); // keine Schleife
  });

  it("Anforderung während eines laufenden Tests: danach läuft ein zweiter, sein Ergebnis geht an den Server", async () => {
    let runs = 0;
    let release: (() => void) | undefined;
    const { settings, reports } = withNet([{}, { selfTestRequestedAt: "2999-01-01T00:00:00.000Z" }], async () => {
      const n = ++runs;
      if (n === 1) await new Promise<void>((r) => (release = r));
      return result(`2026-12-10T10:00:0${n}.000Z`);
    });
    const first = settings.runSelfTest(true);
    await settings.refresh(); // Anforderung trifft ein, Test 1 hängt
    expect(runs).toBe(1);
    release?.();
    await first;
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(2);
    await settings.refresh();
    expect(reports.at(-1)).toEqual(result("2026-12-10T10:00:02.000Z"));
  });

  it("Anforderung nicht neuer als das Ergebnis löst nichts aus", async () => {
    let runs = 0;
    const { settings } = withNet([{ selfTestRequestedAt: "2020-01-01T00:00:00.000Z" }], async () => {
      runs++;
      return result("2026-12-10T10:00:00.000Z");
    });
    await settings.runSelfTest(true);
    await settings.refresh();
    await new Promise((r) => setTimeout(r, 20));
    expect(runs).toBe(1);
  });

  it("ein fehlschlagender Selbsttest wirft nicht", async () => {
    const { settings } = withNet([{}], async () => {
      throw new Error("kaputt");
    });
    await expect(settings.runSelfTest(true)).resolves.toBeUndefined();
    expect(settings.sandboxNet).toBeUndefined();
  });
});

describe("Kapazität je Worker", () => {
  const withReplies = (replies: (SettingsReply | Error)[], workerId?: string, b: SettingsBase = base) => {
    const calls: string[] = [];
    let i = 0;
    const api = {
      settings: async (id: string) => {
        calls.push(id);
        const next = replies[Math.min(i++, replies.length - 1)] ?? {};
        if (next instanceof Error) throw next;
        return next;
      },
    };
    const log: Logger = { debug() {}, info() {}, error() {}, warn() {} };
    return { settings: new WorkerSettings({ api: api as never, base: b, log, ...(workerId ? { workerId } : {}) }), calls };
  };

  it("Vorrang: Wert dieses Workers vom Server > Umgebung/Datei > Standard 1", async () => {
    const { settings } = withReplies([{ values: { "worker.concurrency": 6 } }, { values: { "worker.concurrency": null } }]);
    expect(settings.concurrency).toBe(2); // Umgebung
    await settings.refresh();
    expect(settings.concurrency).toBe(6); // UI dieses Workers, ohne Neustart
    await settings.refresh();
    expect(settings.concurrency).toBe(2); // zurückgesetzt
    const dflt = withReplies([{ values: {} }], undefined, { ...base, concurrency: { value: 1, source: "default" } });
    await dflt.settings.refresh();
    expect(dflt.settings.concurrency).toBe(1);
  });

  it("stabile Kennung aus der Konfiguration, sonst zufällig je Prozess", async () => {
    const fixed = withReplies([{ values: {} }], "labor-1");
    await fixed.settings.refresh();
    expect(fixed.calls).toEqual(["labor-1"]);
    expect(fixed.settings.workerId).toBe("labor-1");
    const a = withReplies([{ values: {} }]).settings.workerId;
    const b = withReplies([{ values: {} }]).settings.workerId;
    expect(a).toMatch(/^worker-[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });

  it("Fehler des Servers behält den letzten Stand", async () => {
    const { settings } = withReplies([{ values: { "worker.concurrency": 4 } }, new NetworkError("weg")]);
    await settings.refresh();
    await settings.refresh();
    expect(settings.concurrency).toBe(4);
  });
});

describe("QUINE_WORKER_ID", () => {
  const env = (extra: Record<string, string> = {}) => ({ QUINE_SERVER_URL: "http://127.0.0.1:3001", QUINE_WORKER_TOKEN: "t", QUINE_DATA_DIR: mkdtempSync(join(tmpdir(), "qw-")), ...extra });
  it("ohne Angabe keine feste Kennung; gültige Kennung wird übernommen; ungültige bricht den Start ab", () => {
    expect(loadWorkerConfig(env()).config.workerId).toBeUndefined();
    expect(loadWorkerConfig(env({ QUINE_WORKER_ID: "labor-1" })).config.workerId).toBe("labor-1");
    expect(() => loadWorkerConfig(env({ QUINE_WORKER_ID: "a b" }))).toThrow("QUINE_WORKER_ID");
    expect(() => loadWorkerConfig(env({ QUINE_WORKER_ID: "x".repeat(101) }))).toThrow("QUINE_WORKER_ID");
  });
});

describe("WorkerSettings: skills.* (Entscheidung 0029, Baustein B)", () => {
  it("ohne Werte all für alle Rollen", async () => {
    const { settings } = setup([{ values: {}, projects: { p1: { "snapshot.intervalMs": 5000 } } }]);
    await settings.refresh();
    expect(settings.skills("p1").planner).toEqual({ mode: "all", names: [] });
    expect(settings.skills("unbekannt").reviewer).toEqual({ mode: "all", names: [] });
  });

  it("übernimmt Projektwerte aus POST /worker/settings; Ungültiges wird none", async () => {
    const { settings } = setup([{ values: {}, projects: { p1: { "skills.planner": "none", "skills.implementer": " a, b ,a" }, p2: { "skills.reviewer": "../x", "skills.planner": 3 } } }]);
    await settings.refresh();
    expect(settings.skills("p1")).toEqual({ planner: { mode: "none", names: [] }, implementer: { mode: "list", names: ["a", "b"] }, reviewer: { mode: "all", names: [] }, "plan-critic": { mode: "all", names: [] } });
    expect(settings.skills("p2").reviewer).toEqual({ mode: "none", names: [], invalid: true });
    expect(settings.skills("p2").planner.invalid).toBe(true);
  });
});

describe("skills.<rolle>.invoke", () => {
  it("parseSkillInvoke: Reihenfolge, Leerraum, Duplikate; ungültig oder nicht gesetzt = leer", () => {
    expect(parseSkillInvoke(" b , a,b,, c.d ")).toEqual(["b", "a", "c.d"]);
    expect(parseSkillInvoke(undefined)).toEqual([]);
    expect(parseSkillInvoke("")).toEqual([]);
    const many = Array.from({ length: 11 }, (_, i) => `s${i}`).join(",");
    for (const v of [5, null, ["a"], "all", "none", "a,all", "quine:a", "repo:a", "../x", "a/b", "a b", many, "a".repeat(1001)]) expect(parseSkillInvoke(v), JSON.stringify(v)).toEqual([]);
  });

  it("WorkerSettings übernimmt Projektwerte aus POST /worker/settings", async () => {
    const { settings } = setup([{ values: {}, projects: { p1: { "skills.planner.invoke": "spec,plan", "skills.reviewer.invoke": "x/y" } } }]);
    await settings.refresh();
    expect(settings.skillInvoke("p1")).toEqual({ planner: ["spec", "plan"], "plan-critic": [], implementer: [], reviewer: [] });
    expect(settings.skillInvoke("unbekannt")).toEqual(DEFAULT_SKILL_INVOKE);
  });
});

describe("WorkerSettings: Bericht von Platz und Aufräumen", () => {
  it("sendet disk und sandboxCleanup mit der Meldung; ohne beides nichts davon", async () => {
    const seen: unknown[] = [];
    const api = {
      settings: async (_id: string, _eff: unknown, _jobs: unknown, _net: unknown, extra: unknown) => {
        seen.push(extra);
        return {};
      },
    };
    const log: Logger = { debug() {}, info() {}, error() {}, warn() {} };
    const disk = { entries: [{ label: "docker", freeBytes: 5, totalBytes: 100, freePercent: 5 }], accepting: false, minFreePercent: 10 };
    const cleanup = { removedTotal: 2, failedTotal: 1, lastSweepAt: "2026-12-11T10:00:00.000Z" };
    const withReport = new WorkerSettings({ api: api as never, base, log, disk: async () => disk, cleanup: () => cleanup });
    await withReport.refresh();
    const plain = new WorkerSettings({ api: api as never, base, log });
    await plain.refresh();
    expect(seen).toEqual([{ disk, sandboxCleanup: cleanup }, {}]);
  });

  it("ein Fehler beim Messen verhindert die Meldung nicht", async () => {
    const seen: unknown[] = [];
    const api = { settings: async (_i: string, _e: unknown, _j: unknown, _n: unknown, extra: unknown) => void seen.push(extra) as never };
    const s = new WorkerSettings({ api: api as never, base, log: { debug() {}, info() {}, error() {}, warn() {} }, disk: async () => Promise.reject(new Error("x")) });
    await s.refresh();
    expect(seen).toEqual([{}]);
  });
});

describe("Build-Commit in der Meldung", () => {
  beforeEach(() => vi.useRealTimers());
  const log: Logger = { debug() {}, info() {}, error() {}, warn() {} };

  it("buildSha geht im fünften Argument (extra) an den Server; ohne Angabe fehlt es", async () => {
    const seen: unknown[] = [];
    const api = { settings: async (_id: string, _e: unknown, _j: unknown, _n: unknown, extra: unknown) => (seen.push(extra), {}) };
    await new WorkerSettings({ api: api as never, base, log, buildSha: "abc1234" }).refresh();
    await new WorkerSettings({ api: api as never, base, log }).refresh();
    expect(seen).toEqual([{ buildSha: "abc1234" }, {}]);
  });
});

describe("buildSha()", () => {
  const fail = () => {
    throw new Error("kein git");
  };
  it("QUINE_BUILD_SHA, ungültiger Wert wird verworfen, Rückfall auf git, sonst undefined", () => {
    expect(buildSha({ QUINE_BUILD_SHA: " ABCDEF1234 " }, fail)).toBe("abcdef1234");
    expect(buildSha({ QUINE_BUILD_SHA: "nicht-hex" }, () => `${"a".repeat(40)}\n`)).toBe("a".repeat(40));
    expect(buildSha({ QUINE_BUILD_SHA: "abc" }, fail)).toBeUndefined();
    expect(buildSha({}, fail)).toBeUndefined();
  });
});

describe("WorkerSettings: Bericht der Last", () => {
  it("sendet host mit der Meldung; ohne Messung kein Feld, Fehler verhindern die Meldung nicht", async () => {
    const seen: unknown[] = [];
    const api = { settings: async (_i: string, _e: unknown, _j: unknown, _n: unknown, extra: unknown) => void seen.push(extra) as never };
    const log: Logger = { debug() {}, info() {}, error() {}, warn() {} };
    const host = { cpuPercent: 12.5, memTotalBytes: 100, memFreeBytes: 40, containers: 2 };
    await new WorkerSettings({ api: api as never, base, log, host: async () => host }).refresh();
    await new WorkerSettings({ api: api as never, base, log, host: async () => undefined }).refresh();
    await new WorkerSettings({ api: api as never, base, log, host: async () => Promise.reject(new Error("x")) }).refresh();
    expect(seen).toEqual([{ host }, {}, {}]);
  });
});
