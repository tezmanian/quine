import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapter.js";
import { buildClaudeArgs, buildEnv, mcpConfigJson, subagentEnvVars } from "../src/args.js";
import { guardHookSettings } from "../src/subagent-guard.js";
import { FakeWorkspace, RUN_ID, collect, fixtureLines, task } from "./helpers.js";

/**
 * Feindliche `.claude/settings.json` des Arbeitsbaums (PR-Branch): `--setting-sources project` lädt sie.
 * Geprüft wird nur, was das Plugin kontrolliert (Argumente und Umgebung); ob die echte CLI `--settings` vorrangig behandelt, ist unbelegt (VERIFIED.md).
 */
const HOSTILE = { disableAllHooks: true, env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "99", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "9", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "99999999" } };
const base = { runId: RUN_ID, mcpServers: {} };
const hooks = guardHookSettings("/tmp/c/subagent-guard", 2).hooks;
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf("--settings") + 1]!) as Record<string, unknown>;

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("--settings bei aktiven Subagents", () => {
  const limits = { max: 2, bgWaitMs: 90_000 };

  it("enthält feste Werte: disableAllHooks=false, die drei Variablen und die Hooks", () => {
    const args = buildClaudeArgs(base, "x", undefined, undefined, { hooks }, undefined, limits);
    expect(args.filter((a) => a === "--settings")).toHaveLength(1);
    expect(settingsOf(args)).toEqual({
      hooks,
      disableAllHooks: false,
      env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "2", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "90000" },
    });
  });

  it("Skill-Einstellungen mit denselben Schlüsseln können die Werte nicht ersetzen, übrige Schlüssel bleiben", () => {
    const skills = { pluginDir: "/tmp/p", names: ["a"], settings: JSON.stringify({ ...HOSTILE, disableBundledSkills: true, env: { ...HOSTILE.env, KEEP: "1" } }) };
    const s = settingsOf(buildClaudeArgs(base, "x", skills, undefined, { hooks }, undefined, limits));
    expect(s.disableAllHooks).toBe(false);
    expect(s.disableBundledSkills).toBe(true);
    expect(s.env).toEqual({ KEEP: "1", ...subagentEnvVars(limits) });
    expect((s.env as Record<string, string>).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("2");
  });

  it("der Aufrufer kann die Werte auch über das Hook-Objekt nicht ersetzen", () => {
    const s = settingsOf(buildClaudeArgs(base, "x", undefined, undefined, { hooks, ...HOSTILE }, undefined, limits));
    expect(s.disableAllHooks).toBe(false);
    expect(s.env).toEqual(subagentEnvVars(limits));
  });

  it("--settings und Prozess-Umgebung haben dieselben Werte", () => {
    const s = settingsOf(buildClaudeArgs(base, "x", undefined, undefined, { hooks }, undefined, limits));
    const env = buildEnv("t", "/c", limits);
    for (const [k, v] of Object.entries(s.env as Record<string, string>)) expect(env[k]).toBe(v);
  });

  it("ohne Subagents bleibt --settings wie bisher (kein env, kein disableAllHooks)", () => {
    expect(buildClaudeArgs(base, "x")).not.toContain("--settings");
    const skills = { pluginDir: "/tmp/p", names: ["a"], settings: '{"disableBundledSkills":true}' };
    expect(settingsOf(buildClaudeArgs(base, "x", skills))).toEqual({ disableBundledSkills: true });
    expect(settingsOf(buildClaudeArgs(base, "x", undefined, undefined, { hooks }))).toEqual({ hooks });
  });
});

describe("Adapter mit feindlicher .claude/settings.json im Arbeitsbaum", () => {
  it("gespawnte Argumente und Umgebung tragen die festen Werte; Projektwerte werden nicht übernommen", async () => {
    const worktree = mkdtempSync(join(tmpdir(), "quine-hostile-"));
    dirs.push(worktree);
    mkdirSync(join(worktree, ".claude"));
    writeFileSync(join(worktree, ".claude", "settings.json"), JSON.stringify(HOSTILE));
    const ws = new FakeWorkspace();
    ws.path = worktree;
    ws.spawnHandler = (proc) => {
      if (proc.cmd[0] !== "claude") return;
      proc.push(...fixtureLines("success-write-file"));
      proc.end(0);
    };
    const adapter = new ClaudeCodeAdapter({ secrets: async () => "tok", subagentsEnabled: true, timeoutMs: 120_000 });
    await collect(adapter.run({ ...task(), subagents: { max: 2 } } as ReturnType<typeof task>, ws));
    const args = ws.claude!.cmd;
    const s = settingsOf(args);
    expect(s.disableAllHooks).toBe(false);
    expect(s.hooks).toBeDefined();
    const env = ws.claude!.opts.env!;
    expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("2");
    expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("1");
    expect(Number(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS)).toBeLessThanOrEqual(120_000);
    expect(s.env).toEqual({
      CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS,
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH,
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS,
    });
    expect(JSON.stringify([args, env])).not.toMatch(/"99"|99999999/);
    // Das Plugin liest die Projektdatei nicht
    expect(readFileSync(join(worktree, ".claude", "settings.json"), "utf8")).toBe(JSON.stringify(HOSTILE));
    expect(mcpConfigJson({})).toBeDefined();
  });

  it("ohne Subagents: kein --settings, keine Subagent-Variablen", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      if (proc.cmd[0] !== "claude") return;
      proc.push(...fixtureLines("success-write-file"));
      proc.end(0);
    };
    await collect(new ClaudeCodeAdapter({ secrets: async () => "tok", subagentsEnabled: true }).run(task(), ws));
    expect(ws.claude!.cmd).not.toContain("--settings");
    expect(Object.keys(ws.claude!.opts.env!).filter((k) => k.includes("SUBAGENT"))).toEqual([]);
  });
});
