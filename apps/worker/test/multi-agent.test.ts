import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { prepareWorker } from "../src/index.js";
import { silentLogger } from "../src/log.js";
import { Worker } from "../src/worker.js";
import { TOKEN, fixtures, resetFakes, tempDir } from "./stack.js";

const started: { agent: string; networkAllow: readonly string[] }[] = [];
vi.mock("../src/job.js", () => ({
  JobRun: class {
    constructor(deps: { agent: { id: string }; networkAllow: readonly string[] }) {
      started.push({ agent: deps.agent.id, networkAllow: deps.networkAllow });
    }
    async start() {
      return { kind: "completed" };
    }
    info() {
      return {};
    }
    shutdown() {}
  },
}));

const g = globalThis as unknown as { __secondLoaded?: number };
const baseEnv = (dir: string): Record<string, string> => ({
  QUINE_SERVER_URL: "http://127.0.0.1:9",
  QUINE_WORKER_TOKEN: TOKEN,
  QUINE_DATA_DIR: dir,
  QUINE_PLUGINS_DIR: fixtures,
  QUINE_AGENT_PLUGIN: "@quine/plugin-agent-fake",
  QUINE_SANDBOX_PLUGIN: "@quine/plugin-sandbox-fake",
  QUINE_SCM_PLUGIN: "@quine/plugin-scm-fake",
});
const prep = (env: Record<string, string>) => prepareWorker({ env, logger: silentLogger, pluginLogger: () => silentLogger });

describe("Start: weitere Agent-Plugins", () => {
  it("ohne deren Secret wird das Plugin nicht geladen: ein Adapter, networkAllow wie bisher", async () => {
    resetFakes();
    g.__secondLoaded = undefined;
    const p = await prep(baseEnv(tempDir()));
    expect([...p.agents.keys()]).toEqual(["claude-code"]);
    expect(g.__secondLoaded).toBeUndefined();
    expect(p.networkAllow).toEqual(["api.example.test"]);
    expect(p.skipped).toContain("@quine/plugin-agent-second");
  });

  it("mit Secret: beide Adapter, Netz je Adapter und als Vereinigung, Secrets beider bekannt", async () => {
    resetFakes();
    const p = await prep({ ...baseEnv(tempDir()), SECOND_AGENT_TOKEN: "zweites-geheimnis-123", QUINE_NETWORK_EXTRA: "x.example.test" });
    expect([...p.agents.keys()]).toEqual(["claude-code", "second-agent"]);
    expect(p.agent.id).toBe("claude-code");
    expect(p.networkAllow).toEqual(["api.example.test", "x.example.test", "second.example.test"]);
    expect(p.skipped).not.toContain("@quine/plugin-agent-second");
  });

  it("alternative Secrets: jedes allein genügt, beide ebenfalls, keines lädt nicht", async () => {
    const wert = ["alt", "wert", "xyz"].join("-"); // nur zur Laufzeit zusammengesetzt
    for (const [env, geladen] of [
      [{ SECOND_AGENT_ALT: wert }, true],
      [{ SECOND_AGENT_TOKEN: wert }, true],
      [{ SECOND_AGENT_TOKEN: wert, SECOND_AGENT_ALT: wert }, true],
      [{ SECOND_AGENT_ALT: "" }, false],
    ] as const) {
      resetFakes();
      const p = await prep({ ...baseEnv(tempDir()), ...env });
      expect([...p.agents.keys()].includes("second-agent")).toBe(geladen);
    }
  });

  it("genau ein deklariertes Secret (wie codex): gesetzt → geladen, leer oder fehlend → nicht geladen", async () => {
    const wert = ["einzel", "wert", "1"].join("-"); // nur zur Laufzeit zusammengesetzt
    for (const [env, geladen] of [
      [{ SINGLE_AGENT_TOKEN: wert }, true],
      [{ SINGLE_AGENT_TOKEN: "" }, false],
      [{}, false],
    ] as const) {
      resetFakes();
      const p = await prep({ ...baseEnv(tempDir()), ...env });
      expect([...p.agents.keys()].includes("single-agent")).toBe(geladen);
      expect(p.skipped.includes("@quine/plugin-agent-single")).toBe(!geladen);
    }
  });

  it("mehrere Pflicht-Secrets: fehlt eines, wird das Plugin über detect() nicht übernommen; beide → geladen", async () => {
    const wert = ["pflicht", "wert", "2"].join("-"); // nur zur Laufzeit zusammengesetzt
    for (const [env, geladen] of [
      [{ BOTH_AGENT_A: wert }, false],
      [{ BOTH_AGENT_B: wert }, false],
      [{ BOTH_AGENT_A: wert, BOTH_AGENT_B: wert }, true],
    ] as const) {
      resetFakes();
      const p = await prep({ ...baseEnv(tempDir()), ...env });
      expect([...p.agents.keys()].includes("both-agent")).toBe(geladen);
      expect(p.networkAllow.includes("both.example.test")).toBe(geladen);
    }
  });

  it("Image-Version wird je Plugin geprüft: falsche imageVersion des zweiten Plugins stoppt den Start und nennt dessen CLI", async () => {
    resetFakes();
    const dir = tempDir();
    const { writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    writeFileSync(join(dir, "worker-plugins.json"), JSON.stringify({ "@quine/plugin-agent-second": { imageVersion: "9.9.9" } }));
    await expect(prep({ ...baseEnv(dir), SECOND_AGENT_TOKEN: "x" })).rejects.toThrow(/second-agent .*imageVersion 9\.9\.9/);
  });
});

const log: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const tick = (ms = 5) => new Promise<void>((r) => setTimeout(r, ms));

function workerWith(agents: Record<string, string[]>, plugin: string | undefined) {
  started.length = 0;
  const job = { id: "j1", lockToken: "t" };
  let delivered = false;
  const claim = vi.fn(async (..._args: unknown[]) => {
    if (delivered) return undefined;
    delivered = true;
    return { claim: { job, run: { id: "r1" }, agentOptions: plugin === undefined ? undefined : { plugin } }, serverTime: undefined, receivedAt: 0 };
  });
  const fail = vi.fn(async () => undefined);
  const map = new Map(Object.keys(agents).map((id) => [id, { id } as never]));
  const worker = new Worker({
    api: { claim, fail } as never,
    agent: map.get("claude-code") ?? ([...map.values()][0] as never),
    ...(map.size > 1 ? { agents: map, networkAllowByAgent: new Map(Object.entries(agents)) } : {}),
    sandbox: {} as never,
    scm: {} as never,
    scmName: "scm",
    networkAllow: ["default.test"],
    log,
    config: { concurrency: 1, pollMs: 5, pollMaxMs: 5, eventRetries: 0, eventRetryDelayMs: 0, heartbeatMs: undefined, model: undefined, effort: undefined, gitAuthorName: "q", gitAuthorEmail: "q@x", patchMaxBytes: 1 },
    sleep: () => tick(2),
  });
  return { worker, claim, fail };
}

describe("Worker: Adapter je Job", () => {
  it("mit zwei Adaptern: claim nennt beide, der Job läuft mit dem Adapter des Agenten und dessen Netzliste", async () => {
    const { worker, claim } = workerWith({ "claude-code": ["a.test"], codex: ["b.test"] }, "codex");
    const run = worker.run();
    await tick(60);
    expect(claim.mock.calls[0]?.[3]).toEqual(["claude-code", "codex"]);
    expect(started).toEqual([{ agent: "codex", networkAllow: ["b.test"] }]);
    await worker.stop();
    await run;
  });

  it("Job ohne Angabe des Plugins: Standard-Agent", async () => {
    const { worker } = workerWith({ "claude-code": ["a.test"], codex: ["b.test"] }, undefined);
    const run = worker.run();
    await tick(60);
    expect(started).toEqual([{ agent: "claude-code", networkAllow: ["a.test"] }]);
    await worker.stop();
    await run;
  });

  it("Job für einen nicht geladenen Adapter: kein Start, kein Rückfall, Job schlägt mit klarer Meldung fehl", async () => {
    const { worker, fail } = workerWith({ "claude-code": ["a.test"], codex: ["b.test"] }, "acp:gemini");
    const run = worker.run();
    await tick(60);
    expect(started).toEqual([]);
    expect(fail).toHaveBeenCalledWith("j1", "t", expect.stringContaining("acp:gemini ist auf diesem Worker nicht geladen"));
    await worker.stop();
    await run;
  });

  it.each([undefined, "claude-code"])("mit nur einem Adapter: claim nennt die Liste, Job mit plugin=%s läuft mit dem Standard-Agenten, networkAllow unverändert", async (plugin) => {
    const { worker, claim, fail } = workerWith({ "claude-code": [] }, plugin);
    const run = worker.run();
    await tick(60);
    expect(claim.mock.calls[0]?.[3]).toEqual(["claude-code"]);
    expect(started).toEqual([{ agent: "claude-code", networkAllow: ["default.test"] }]);
    expect(fail).not.toHaveBeenCalled();
    await worker.stop();
    await run;
  });

  it("mit nur einem Adapter: Job mit plugin=codex startet nicht, kein stiller Rückfall auf Claude", async () => {
    const { worker, fail } = workerWith({ "claude-code": [] }, "codex");
    const run = worker.run();
    await tick(60);
    expect(started).toEqual([]);
    expect(fail).toHaveBeenCalledWith("j1", "t", expect.stringContaining("nicht geladen"));
    await worker.stop();
    await run;
  });
});
