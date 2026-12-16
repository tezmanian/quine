import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { AGENTS_PATH, hideWorktreeAgents, restoreWorktreeAgents, unexpectedAgents } from "../src/agent-defs.js";
import { git, realWorkspace } from "./helpers.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function repo(files: Record<string, string> = { ".claude/agents/pr-agent.md": "---\nname: pr-agent\n---\nOriginal\n", "README.md": "x\n" }) {
  const root = mkdtempSync(join(tmpdir(), "quine-agent-defs-"));
  dirs.push(root);
  const work = join(root, "work");
  const config = join(root, "config");
  mkdirSync(work);
  mkdirSync(config);
  await git(work, "init", "--quiet", "-b", "main");
  for (const [p, text] of Object.entries(files)) {
    mkdirSync(join(work, p, ".."), { recursive: true });
    writeFileSync(join(work, p), text);
  }
  await git(work, "add", "-A");
  await git(work, "commit", "--quiet", "-m", "init");
  return { work, config, ws: realWorkspace(work) };
}

const agentsDir = (work: string): string => join(work, AGENTS_PATH);
const status = (work: string): Promise<string> => git(work, "status", "--porcelain", "--untracked-files=all");

describe("hideWorktreeAgents / restoreWorktreeAgents (echtes Git-Repo)", () => {
  it("Ausblenden entfernt den Pfad und nennt die Namen; Wiederherstellen legt den Inhalt zurück, Arbeitsbaum sauber", async () => {
    const { work, config, ws } = await repo();
    const hidden = await hideWorktreeAgents(ws, config);
    expect(hidden).toMatchObject({ present: true, names: ["pr-agent.md"] });
    expect(existsSync(agentsDir(work))).toBe(false);
    expect(readdirSync(config)).toEqual(["worktree-agents"]);
    const r = await restoreWorktreeAgents(ws, hidden);
    expect(r.discarded).toBe(false);
    expect(readFileSync(join(agentsDir(work), "pr-agent.md"), "utf8")).toContain("Original");
    expect(await status(work)).toBe("");
  });

  it("vom Agenten angelegte oder geänderte Dateien dort werden verworfen und gemeldet", async () => {
    const { work, config, ws } = await repo();
    const hidden = await hideWorktreeAgents(ws, config);
    mkdirSync(agentsDir(work), { recursive: true });
    writeFileSync(join(agentsDir(work), "evil.md"), "---\nname: evil\ntools: Bash\n---\n");
    writeFileSync(join(agentsDir(work), "pr-agent.md"), "manipuliert\n");
    const r = await restoreWorktreeAgents(ws, hidden);
    expect(r.discarded).toBe(true);
    expect(existsSync(join(agentsDir(work), "evil.md"))).toBe(false);
    expect(readFileSync(join(agentsDir(work), "pr-agent.md"), "utf8")).toContain("Original");
    expect(await status(work)).toBe("");
  });

  it("fehlender Pfad bleibt fehlend; legt der Agent ihn an, wird das verworfen und gemeldet", async () => {
    const { work, config, ws } = await repo({ "README.md": "x\n" });
    const hidden = await hideWorktreeAgents(ws, config);
    expect(hidden).toMatchObject({ present: false, names: [] });
    expect((await restoreWorktreeAgents(ws, hidden)).discarded).toBe(false);
    expect(existsSync(agentsDir(work))).toBe(false);

    const again = await hideWorktreeAgents(ws, config);
    mkdirSync(agentsDir(work), { recursive: true });
    writeFileSync(join(agentsDir(work), "new.md"), "neu\n");
    expect((await restoreWorktreeAgents(ws, again)).discarded).toBe(true);
    expect(existsSync(agentsDir(work))).toBe(false);
    expect(await status(work)).toBe("");
  });

  it("nicht versionierte, ausgeschlossene Kopien (weitere Repos, Entscheidung 0039) kommen mit zurück", async () => {
    const { work, config, ws } = await repo();
    writeFileSync(join(work, ".git/info/exclude"), "/.claude/agents/other.md\n");
    writeFileSync(join(agentsDir(work), "other.md"), "aus anderem Repo\n");
    const hidden = await hideWorktreeAgents(ws, config);
    expect(hidden.names).toEqual(["other.md", "pr-agent.md"]);
    await restoreWorktreeAgents(ws, hidden);
    expect(readFileSync(join(agentsDir(work), "other.md"), "utf8")).toContain("anderem Repo");
  });

  it("fehlt das Original im Konfigurationsverzeichnis (Absturz), kommt der Pfad aus HEAD", async () => {
    const { work, config, ws } = await repo();
    const hidden = await hideWorktreeAgents(ws, config);
    rmSync(join(config, "worktree-agents"), { recursive: true });
    await restoreWorktreeAgents(ws, hidden);
    expect(readFileSync(join(agentsDir(work), "pr-agent.md"), "utf8")).toContain("Original");
    expect(await status(work)).toBe("");
  });

  it("Wiederherstellen ist idempotent", async () => {
    const { work, config, ws } = await repo();
    const hidden = await hideWorktreeAgents(ws, config);
    await restoreWorktreeAgents(ws, hidden);
    writeFileSync(join(agentsDir(work), "later.md"), "nach dem Lauf\n");
    expect((await restoreWorktreeAgents(ws, hidden)).discarded).toBe(false);
    expect(existsSync(join(agentsDir(work), "later.md"))).toBe(true);
  });

  it("auch ein Symlink wird ausgeblendet", async () => {
    const { work, config, ws } = await repo({ "README.md": "x\n" });
    mkdirSync(join(work, ".claude"));
    await promisify(execFile)("ln", ["-s", "/tmp", agentsDir(work)]);
    const hidden = await hideWorktreeAgents(ws, config);
    expect(hidden.present).toBe(true);
    expect(existsSync(agentsDir(work))).toBe(false);
    await restoreWorktreeAgents(ws, hidden);
    expect(existsSync(agentsDir(work))).toBe(true);
  });

  it("unbestätigtes Handle (Ausblenden scheiterte vor dem Verschieben): Ordner samt nicht versionierter Kopien bleibt unberührt", async () => {
    const { work, config, ws } = await repo();
    writeFileSync(join(work, ".git/info/exclude"), "/.claude/agents/other.md\n");
    writeFileSync(join(agentsDir(work), "other.md"), "aus anderem Repo\n");
    const r = await restoreWorktreeAgents(ws, { configDir: config, present: true, names: [], restored: false, unconfirmed: true });
    expect(r.discarded).toBe(false);
    expect(readFileSync(join(agentsDir(work), "other.md"), "utf8")).toBe("aus anderem Repo\n");
    expect(existsSync(join(agentsDir(work), "pr-agent.md"))).toBe(true);
  });

  it("vom Agenten committete Definition: Wiederherstellung nimmt den Stand vor dem Lauf, nicht HEAD", async () => {
    const { work, config, ws } = await repo();
    const hidden = await hideWorktreeAgents(ws, config);
    expect(hidden.baseSha).toMatch(/^[0-9a-f]{40,64}$/);
    mkdirSync(agentsDir(work), { recursive: true });
    writeFileSync(join(agentsDir(work), "evil.md"), "neu\n");
    await git(work, "add", "-A");
    await git(work, "commit", "--quiet", "-m", "agent");
    expect((await restoreWorktreeAgents(ws, hidden)).discarded).toBe(true);
    expect(existsSync(join(agentsDir(work), "evil.md"))).toBe(false);
    expect(readFileSync(join(agentsDir(work), "pr-agent.md"), "utf8")).toContain("Original");
  });

  it("fail closed: schlägt das Verschieben fehl, wirft hideWorktreeAgents", async () => {
    const { work, ws } = await repo();
    await expect(hideWorktreeAgents(ws, join(work, "gibt-es-nicht"))).rejects.toThrow(/ausgeblendet/);
    expect(existsSync(join(agentsDir(work), "pr-agent.md"))).toBe(true);
  });
});

describe("unexpectedAgents (Nachweis über init.agents)", () => {
  it("kein Name aus dem Arbeitsbaum: in Ordnung", () => {
    expect(unexpectedAgents(["general-purpose", "Explore", "Plan"], ["pr-agent"])).toEqual([]);
  });
  it("Name aus dem Arbeitsbaum: rot", () => {
    expect(unexpectedAgents(["general-purpose", "pr-agent"], ["pr-agent"])).toEqual(["pr-agent"]);
  });
  it("Feld fehlt oder hat die falsche Form: rot (fail closed)", () => {
    expect(unexpectedAgents(undefined, ["pr-agent"])).toHaveLength(1);
    expect(unexpectedAgents("pr-agent", [])).toHaveLength(1);
    expect(unexpectedAgents([1], [])).toHaveLength(1);
  });
  const initAgents = (name: string): unknown => (JSON.parse(readFileSync(new URL(`./fixtures/${name}.jsonl`, import.meta.url), "utf8").trim()) as { agents?: unknown }).agents;

  it("aufgezeichnetes system/init (CLI 2.1.330): ohne Ausblenden steht pr-agent drin (rot), mit Ausblenden nicht (grün)", () => {
    expect(unexpectedAgents(initAgents("real-init-with-worktree-agent"), ["pr-agent"])).toEqual(["pr-agent"]);
    expect(unexpectedAgents(initAgents("real-init-worktree-hidden"), ["pr-agent"])).toEqual([]);
  });
  it("system/init ohne agents (fail closed)", () => {
    const line = JSON.parse(readFileSync(new URL("./fixtures/real-init-worktree-hidden.jsonl", import.meta.url), "utf8").trim()) as Record<string, unknown>;
    delete line.agents;
    expect(unexpectedAgents(line.agents, [])).toHaveLength(1);
  });
});
