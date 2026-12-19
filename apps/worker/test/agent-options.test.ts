import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask } from "@quine/plugin-sdk";
import { MODEL_PATTERN, describeAgent, describeAgentOptions, effectiveAgentOptions, subagentLimit } from "../src/agent-options.js";
import { loadWorkerConfig } from "../src/config.js";
import { createStack, fakeSandbox, tempDir, waitFor, type Stack } from "./stack.js";

describe("effectiveAgentOptions: Vorrang Claim > Umgebung des Workers > nichts", () => {
  it("Claim schlägt die Umgebung, je Feld getrennt", () => {
    expect(effectiveAgentOptions({ agentOptions: { model: "claim-m", effort: "low" } }, { model: "env-m", effort: "high" })).toEqual({ model: "claim-m", effort: "low" });
    expect(effectiveAgentOptions({ agentOptions: { model: "claim-m" } }, { model: "env-m", effort: "high" })).toEqual({ model: "claim-m", effort: "high" });
    expect(effectiveAgentOptions({ agentOptions: { effort: "medium" } }, { model: "env-m" })).toEqual({ model: "env-m", effort: "medium" });
  });

  it("ohne Claim-Wert gilt die Umgebung, sonst nichts (Standard des Plugins)", () => {
    expect(effectiveAgentOptions({}, { model: "env-m", effort: "high" })).toEqual({ model: "env-m", effort: "high" });
    expect(effectiveAgentOptions({ agentOptions: {} }, {})).toEqual({});
    expect(effectiveAgentOptions({}, { model: undefined, effort: undefined })).toEqual({});
  });

  it("ungültige Claim-Werte werden verworfen (dann gilt die Umgebung)", () => {
    for (const model of ["mit Leerzeichen", "a;b", ".x", "", "a".repeat(129), 5 as unknown as string]) {
      expect(effectiveAgentOptions({ agentOptions: { model } }, { model: "env-m" })).toEqual({ model: "env-m" });
      expect(effectiveAgentOptions({ agentOptions: { model } }, {})).toEqual({});
    }
    for (const effort of ["max", "HIGH", "", 3 as unknown as string]) {
      expect(effectiveAgentOptions({ agentOptions: { effort } }, { effort: "low" })).toEqual({ effort: "low" });
      expect(effectiveAgentOptions({ agentOptions: { effort } }, {})).toEqual({});
    }
  });

  it("gleiche Modellregel wie das Agent-Plugin", async () => {
    const { readFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const args = readFileSync(join(__dirname, "../../../plugins/agent-claude-code/src/args.ts"), "utf8");
    expect(/const MODEL = (\/.*\/);/.exec(args)?.[1]).toBe(String(MODEL_PATTERN));
  });

  it("Text für das Live-Log", () => {
    expect(describeAgentOptions({ model: "opus", effort: "high" })).toBe("Modell: opus · Aufwand: high");
    expect(describeAgentOptions({})).toBe("Modell: Standard des Agents · Aufwand: Standard des Agents");
    expect(describeAgentOptions({ effort: "low" })).toBe("Modell: Standard des Agents · Aufwand: low");
  });
});

describe("Konfiguration: QUINE_MODEL und QUINE_EFFORT", () => {
  const load = (env: Record<string, string>) =>
    loadWorkerConfig({ QUINE_SERVER_URL: "http://127.0.0.1:1", QUINE_WORKER_TOKEN: "t", QUINE_DATA_DIR: tempDir(), ...env }).config;

  it("leere Variablen (docker-compose) gelten als nicht gesetzt", () => {
    const config = load({ QUINE_MODEL: "", QUINE_EFFORT: "" });
    expect(config.model).toBeUndefined();
    expect(config.effort).toBeUndefined();
    const blank = load({ QUINE_MODEL: "  ", QUINE_EFFORT: " " });
    expect([blank.model, blank.effort]).toEqual([undefined, undefined]);
  });

  it("gesetzte Werte bleiben, ungültiger Aufwand scheitert weiter", () => {
    expect(load({ QUINE_MODEL: "opus", QUINE_EFFORT: "high" })).toMatchObject({ model: "opus", effort: "high" });
    expect(() => load({ QUINE_EFFORT: "max" })).toThrow(/QUINE_EFFORT/);
  });
});

describe("Worker: AgentTask und Live-Log", () => {
  const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: ["src/a.ts"], tests: ["t"], risks: [] });

  async function planRun(opts: { settings?: Record<string, unknown>; global?: Record<string, unknown>; env?: Partial<{ model: string; effort: "low" | "medium" | "high" }>; planner?: Record<string, unknown>; subagentsCap?: boolean }) {
    const s = await createStack({
      server: { maxAttempts: 1 },
      worker: opts.env ?? {},
      agent: {
        script: async function* (): AsyncGenerator<AgentEvent> {
          fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
        },
      },
    });
    if (opts.subagentsCap !== undefined) s.quine.plugins.capabilitiesOf = () => ({ subagents: opts.subagentsCap });
    if (opts.planner) expect((await s.api("PUT", "/api/agent-defaults", { defaults: { planner: opts.planner } })).status).toBe(200);
    if (opts.global) expect((await s.api("PATCH", "/api/settings", opts.global)).status).toBe(200);
    const p = await s.project({ automation: "semi-auto" });
    if (opts.settings) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, opts.settings)).status).toBe(200);
    const t = await s.task(p.id, { title: "Aufgabe", body: "x" });
    await s.start();
    await waitFor(async () => (await s.getTask(t.id)).status === "awaiting-approval", 15000, "Plan fertig");
    return { s, t };
  }

  const taskOf = (s: Stack): AgentTask => (s.agent.runs?.[0] as { task: AgentTask }).task;
  const messages = (s: Stack): string[] => s.events.flatMap((e) => (e.type === "run.event" && e.event.type === "message" ? [e.event.text] : []));

  it("Projektwert gelangt in den AgentTask (Vorrang vor global und Umgebung), Start-Nachricht im Live-Log, Lauf zeigt die Werte", async () => {
    const { s, t } = await planRun({
      global: { "agent.model.planner": "global-m", "agent.effort.planner": "low" },
      settings: { "agent.model.planner": "projekt-m", "agent.effort.planner": "high" },
      env: { model: "env-m", effort: "medium" },
    });
    expect(taskOf(s)).toMatchObject({ phase: "plan", model: "projekt-m", effort: "high" });
    expect(messages(s)).toContain("Modell: projekt-m · Aufwand: high");
    const runs = await s.api<{ model?: string; effort?: string }[]>("GET", `/api/tasks/${t.id}/runs`);
    expect(runs.json[0]).toMatchObject({ model: "projekt-m", effort: "high" });
  });

  it("globaler Wert, wenn das Projekt nichts setzt", async () => {
    const { s } = await planRun({ global: { "agent.model.planner": "global-m" }, env: { model: "env-m", effort: "medium" } });
    expect(taskOf(s)).toMatchObject({ model: "global-m", effort: "medium" });
    expect(messages(s)).toContain("Modell: global-m · Aufwand: medium");
  });

  it("nur QUINE_MODEL/QUINE_EFFORT des Workers", async () => {
    const { s } = await planRun({ env: { model: "env-m", effort: "low" } });
    expect(taskOf(s)).toMatchObject({ model: "env-m", effort: "low" });
  });

  it("nichts gesetzt: AgentTask ohne model/effort, Nachricht nennt den Standard des Agents", async () => {
    const { s } = await planRun({});
    const task = taskOf(s);
    expect(task).not.toHaveProperty("model");
    expect(task).not.toHaveProperty("effort");
    expect(messages(s)).toContain("Modell: Standard des Agents · Aufwand: Standard des Agents");
  });

  it("Subagents (0036 E): on mit Fähigkeit → AgentTask.subagents, Prompt nennt die Grenze, Live-Log zeigt sie", async () => {
    const { s } = await planRun({ planner: { subagents: "on", maxSubagents: 2 }, subagentsCap: true });
    expect((taskOf(s) as AgentTask & { subagents?: unknown }).subagents).toEqual({ max: 2 });
    expect(taskOf(s).prompt).toContain("at most 2 at the same time");
    expect(messages(s).some((m) => m.endsWith("· Subagents: bis zu 2"))).toBe(true);
  });

  it("Subagents: aus (Standard oder Plugin ohne Fähigkeit) → kein Feld, Verbotssatz im Prompt", async () => {
    for (const opts of [{}, { planner: { subagents: "on" }, subagentsCap: false }]) {
      const { s } = await planRun(opts);
      expect(taskOf(s)).not.toHaveProperty("subagents");
      expect(taskOf(s).prompt).toContain("You must not start subagents.");
    }
  });

  it("Wert einer anderen Rolle gilt nicht für den Planer", async () => {
    const { s } = await planRun({ settings: { "agent.model.reviewer": "nur-reviewer", "agent.effort.implementer": "high" } });
    expect(taskOf(s)).not.toHaveProperty("model");
    expect(taskOf(s)).not.toHaveProperty("effort");
  });
});

describe("describeAgent: Live-Log-Zeile mit Agent und Hash", () => {
  it("nennt Agent, Rolle und Hash; ohne Agentenbeschreibung nichts", async () => {
    const { describeAgent } = await import("../src/agent-options.js");
    expect(describeAgent({ agentId: "reviewer", role: "reviewer", hash: "0123456789abcdef" })).toBe("Agent: reviewer (Rolle reviewer) · Konfiguration 0123456789abcdef");
    expect(describeAgent({ model: "x" })).toBeUndefined();
    expect(describeAgent(undefined)).toBeUndefined();
    expect(describeAgent({ agentId: "Böse\nid" })).toBeUndefined();
  });
});

describe("subagentLimit (0036 E, 0049 E): fail closed", () => {
  const on = (over: Record<string, unknown> = {}) => ({ role: "planner", subagents: "on" as const, ...over });

  it("nur on zählt; Feld fehlt oder ungültig = aus; Grenze 1–4 geklemmt, Standard 3", () => {
    expect(subagentLimit(undefined)).toBeUndefined();
    expect(subagentLimit({})).toBeUndefined();
    expect(subagentLimit({ role: "planner", maxSubagents: 3 })).toBeUndefined();
    expect(subagentLimit({ role: "planner", subagents: "off", maxSubagents: 3 })).toBeUndefined();
    expect(subagentLimit(on({ subagents: "yes", maxSubagents: 3 }) as never)).toBeUndefined();
    expect(subagentLimit(on())).toBe(3);
    expect(subagentLimit(on({ maxSubagents: 2 }))).toBe(2);
    expect(subagentLimit(on({ maxSubagents: 4 }))).toBe(4);
    expect(subagentLimit(on({ maxSubagents: 5 }))).toBe(4);
    expect(subagentLimit(on({ maxSubagents: 0 }))).toBe(1);
    expect(subagentLimit(on({ maxSubagents: 99 }))).toBe(4);
    expect(subagentLimit(on({ maxSubagents: Number.NaN }))).toBe(3);
    expect(subagentLimit(on({ maxSubagents: "3" }) as never)).toBe(3);
  });

  it("Rolle: nur Planer, Plan-Kritiker und Reviewer; fehlt sie oder ist sie unbekannt, ist es aus (der Worker traut dem Server nicht allein)", () => {
    for (const role of ["planner", "plan-critic", "reviewer"]) expect(subagentLimit(on({ role, maxSubagents: 2 }))).toBe(2);
    for (const role of ["implementer", "ci-fixer", "conflict-resolver", "answerer", "learner", "x", "", 7, undefined]) {
      expect(subagentLimit(on({ role, maxSubagents: 2 }) as never)).toBeUndefined();
    }
    expect(subagentLimit({ subagents: "on", maxSubagents: 2 })).toBeUndefined();
  });

  it("describeAgent ergänzt die Grenze nur bei on und erlaubter Rolle", () => {
    const base = { agentId: "planner", role: "planner", hash: "0123456789abcdef" };
    expect(describeAgent({ ...base, subagents: "on", maxSubagents: 4 })).toBe("Agent: planner (Rolle planner) · Konfiguration 0123456789abcdef · Subagents: bis zu 4");
    expect(describeAgent({ ...base, subagents: "off" })).not.toContain("Subagents");
    expect(describeAgent({ ...base, role: "implementer", subagents: "on", maxSubagents: 4 })).not.toContain("Subagents");
  });
});
