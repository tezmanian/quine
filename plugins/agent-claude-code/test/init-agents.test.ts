import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { hideWorktreeAgents, restoreWorktreeAgents, unexpectedAgents } from "../src/agent-defs.js";
import { DEFAULT_IMAGE_VERSION } from "../src/adapter.js";
import { realWorkspace } from "./helpers.js";

/**
 * Nachweis über `system/init.agents` mit der echten CLI (Entscheidung 0049, Baustein A), ohne Token und ohne API-Aufruf: Die erste Zeile des
 * Streams ist `system/init`. Läuft nur, wenn `claude` in der Version des Images vorhanden ist (sonst übersprungen); die Messung steht in VERIFIED.md.
 */
function cliVersion(): string | undefined {
  try {
    return execFileSync("claude", ["--version"], { encoding: "utf8", timeout: 20_000 }).trim().split(" ")[0];
  } catch {
    return undefined;
  }
}
const version = cliVersion();
const available = version === DEFAULT_IMAGE_VERSION;

async function initAgents(cwd: string, config: string, extra: string[] = []): Promise<unknown> {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--setting-sources", "project", "--permission-prompts", "none", ...extra];
  const child = promisify(execFile)("sh", ["-c", 'echo prompt | timeout 60 claude "$@" | head -n 1', "sh", ...args], { cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: config }, encoding: "utf8" });
  const { stdout } = await child;
  const line = JSON.parse(stdout) as { type?: string; subtype?: string; agents?: unknown; claude_code_version?: string };
  expect(line).toMatchObject({ type: "system", subtype: "init" });
  expect(line.claude_code_version).toBe(DEFAULT_IMAGE_VERSION);
  return line.agents;
}

describe.skipIf(!available)(`init.agents mit der echten CLI ${DEFAULT_IMAGE_VERSION}`, () => {
  const root = mkdtempSync(join(tmpdir(), "quine-init-agents-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "work");
  const config = join(root, "cfg");
  const saved = join(root, "saved");
  for (const d of [work, config, saved, join(work, ".claude/agents")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(work, ".claude/agents/pr-agent.md"), "---\nname: pr-agent\ndescription: Test\n---\nHallo\n");
  execFileSync("git", ["init", "-q", "."], { cwd: work });

  it("Kontrolle: ohne Ausblenden steht die Definition des Arbeitsbaums in init.agents (rot)", async () => {
    expect(unexpectedAgents(await initAgents(work, config), ["pr-agent"])).toEqual(["pr-agent"]);
  }, 90_000);

  it("nach hideWorktreeAgents steht kein Name aus dem Arbeitsbaum in init.agents; danach ist der Ordner zurück", async () => {
    const ws = realWorkspace(work);
    const hidden = await hideWorktreeAgents(ws, saved);
    try {
      const agents = await initAgents(work, config);
      expect(unexpectedAgents(agents, ["pr-agent"])).toEqual([]);
      // Die Sperre je Name ändert die Liste nicht (Entscheidung 0049, Punkt 6): Prüfpunkt ist der Aufruf, nicht die Liste (VERIFIED.md)
      expect(unexpectedAgents(await initAgents(work, config, ["--disallowedTools", "Agent(general-purpose)"]), ["pr-agent"])).toEqual([]);
    } finally {
      await restoreWorktreeAgents(ws, hidden);
    }
    expect((await ws.exec(["ls", "-1A", ".claude/agents"])).stdout.trim()).toBe("pr-agent.md");
  }, 180_000);
});
