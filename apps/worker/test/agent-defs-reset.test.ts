import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { resetAgentDefs } from "../src/agent-defs-reset.js";
import { cloneOf, createStack, fakeSandbox, git, tempDir, waitFor } from "./stack.js";

/** Entscheidung 0049, Baustein A: Der Worker nimmt Löschungen unter `.claude/agents/` zurück, die das Plugin nicht mehr zurückgelegt hat. */

const DEF = "---\nname: pr-agent\n---\nOriginal\n";

function repo(): string {
  const dir = join(tempDir("quine-agent-defs-reset-"), "w");
  mkdirSync(join(dir, ".claude/agents"), { recursive: true });
  git(join(dir, ".."), "init", "--quiet", "-b", "main", dir);
  writeFileSync(join(dir, ".claude/agents/pr-agent.md"), DEF);
  writeFileSync(join(dir, "README.md"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", "init");
  return dir;
}

const ws = (dir: string): Pick<Workspace, "exec"> => ({
  exec: async (cmd) => {
    try {
      const { stdout, stderr } = await promisify(execFile)(cmd[0]!, cmd.slice(1), { cwd: dir, encoding: "utf8" });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const e = error as { code?: number; stdout?: string; stderr?: string };
      return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  },
});

const head = (dir: string): string => git(dir, "rev-parse", "HEAD").trim();

describe("resetAgentDefs (echtes Git-Repo)", () => {
  it("Löschung (Plugin hat nicht zurückgelegt) wird auf den Startstand zurückgesetzt, der Arbeitsbaum ist danach sauber", async () => {
    const dir = repo();
    const start = head(dir);
    rmSync(join(dir, ".claude/agents"), { recursive: true });
    expect(git(dir, "status", "--porcelain")).toContain(" D .claude/agents/pr-agent.md");
    expect(await resetAgentDefs(ws(dir), start)).toEqual([".claude/agents/pr-agent.md"]);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("nichts geändert: nichts zu tun; geänderte und neue Dateien werden verworfen und gemeldet (weder still verloren noch durchgereicht)", async () => {
    const dir = repo();
    const start = head(dir);
    expect(await resetAgentDefs(ws(dir), start)).toEqual([]);
    writeFileSync(join(dir, ".claude/agents/pr-agent.md"), "geändert\n");
    writeFileSync(join(dir, ".claude/agents/neu.md"), "neu\n");
    expect(await resetAgentDefs(ws(dir), start)).toEqual([".claude/agents/neu.md", ".claude/agents/pr-agent.md"]);
    expect(git(dir, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(dir, ".claude/agents/pr-agent.md"), "utf8")).toBe(DEF);
  });

  it("vom Agenten committete neue Definition und Löschung: Arbeitsbaum und Index stehen danach wie im Startstand", async () => {
    const dir = repo();
    const start = head(dir);
    writeFileSync(join(dir, ".claude/agents/evil.md"), "neu\n");
    git(dir, "rm", "-q", ".claude/agents/pr-agent.md");
    git(dir, "add", "-A");
    git(dir, "commit", "--quiet", "-m", "agent");
    expect(await resetAgentDefs(ws(dir), start)).toEqual([".claude/agents/evil.md", ".claude/agents/pr-agent.md"]);
    expect(git(dir, "diff", "--name-status", "--cached", start)).toBe("");
    expect(git(dir, "diff", "--name-status", start)).toBe("");
    expect(existsSync(join(dir, ".claude/agents/evil.md"))).toBe(false);
    expect(readFileSync(join(dir, ".claude/agents/pr-agent.md"), "utf8")).toBe(DEF);
  });

  it("Änderung außerhalb von .claude/agents bleibt; ohne Startstand, bei Merge und bei Git-Fehlern passiert nichts, es wird nie geworfen", async () => {
    const dir = repo();
    const start = head(dir);
    rmSync(join(dir, "README.md"));
    expect(await resetAgentDefs(ws(dir), start)).toEqual([]);
    expect(git(dir, "status", "--porcelain")).toContain(" D README.md");
    rmSync(join(dir, ".claude/agents"), { recursive: true });
    expect(await resetAgentDefs(ws(dir), undefined)).toEqual([]);
    expect(await resetAgentDefs({ exec: async () => Promise.reject(new Error("weg")) }, start)).toEqual([]);
    expect(await resetAgentDefs({ exec: async () => ({ code: 128, stdout: "", stderr: "fatal" }) }, start)).toEqual([]);
    writeFileSync(join(dir, ".git/MERGE_HEAD"), `${start}\n`);
    expect(await resetAgentDefs(ws(dir), start)).toEqual([]);
    expect(existsSync(join(dir, ".claude/agents"))).toBe(false);
  });
});

describe("Job: Klon nach Abbruch des Adapters ohne Wiederherstellung (echter Test-Server)", () => {
  it.each(["entfernt", "committet"] as const)("Agent hat .claude/agents %s: im Branch steht netto nichts unter .claude/agents", async (mode) => {
    const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
    const messages: string[] = [];
    const s = await createStack({
      server: { maxAttempts: 1 },
      agent: {
        script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
          if (t.phase === "plan") {
            fakeSandbox().planFile = PLAN;
            yield { type: "done", ok: true, summary: "Plan geschrieben" };
            return;
          }
          if (t.phase === "review") {
            delete fakeSandbox().planFile;
            mkdirSync(join(cloneOf(ws), ".quine"), { recursive: true });
            writeFileSync(join(cloneOf(ws), ".quine/review.json"), JSON.stringify({ findings: [] }));
            yield { type: "done", ok: true, summary: "Geprüft" };
            return;
          }
          // Wie ein Absturz des Plugins nach dem Ausblenden: Der Ordner ist weg, nichts legt ihn zurück
          if (mode === "entfernt") rmSync(join(cloneOf(ws), ".claude/agents"), { recursive: true, force: true });
          else {
            // Agent committet selbst: neue Definition, Löschung der bestehenden
            mkdirSync(join(cloneOf(ws), ".claude/agents"), { recursive: true });
            writeFileSync(join(cloneOf(ws), ".claude/agents/evil.md"), "---\nname: evil\n---\nx\n");
            git(cloneOf(ws), "rm", "-q", ".claude/agents/pr-agent.md");
            git(cloneOf(ws), "add", "-f", ".claude/agents/evil.md");
            git(cloneOf(ws), "-c", "user.name=a", "-c", "user.email=a@example.org", "commit", "--quiet", "-m", "Definitionen");
          }
          mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
          writeFileSync(join(cloneOf(ws), "src/a.ts"), "export const a = 1;\n");
          yield { type: "done", ok: true, summary: "Umgesetzt" };
        },
      },
    });
    // Definition im Standard-Branch des Remotes
    const work = join(tempDir("quine-agent-defs-reset-"), "w");
    git(tempDir("quine-agent-defs-reset-"), "clone", "--quiet", s.remote, work);
    git(work, "checkout", "--quiet", "main");
    mkdirSync(join(work, ".claude/agents"), { recursive: true });
    writeFileSync(join(work, ".claude/agents/pr-agent.md"), DEF);
    git(work, "add", "-f", ".");
    git(work, "commit", "--quiet", "-m", "Definition");
    git(work, "push", "--quiet", "origin", "main");

    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" })).status).toBe(200);
    await s.task(p.id, { title: "Login bauen", body: "" });
    await s.start();
    const branch = await waitFor(() => git(s.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/quine").trim().split("\n")[0] || undefined, 60_000, "Branch im Remote");
    const tree = git(s.remote, "ls-tree", "-r", "--name-only", branch).split("\n");
    expect(tree).toContain(".claude/agents/pr-agent.md");
    expect(tree).toContain("src/a.ts");
    const diff = git(s.remote, "diff", "--name-status", `main...${branch}`);
    expect(diff).not.toMatch(/\.claude\/agents/);
    expect(tree).not.toContain(".claude/agents/evil.md");
    for (const c of s.calls("/events")) for (const e of c.body as AgentEvent[]) if (e.type === "message") messages.push(e.text);
    expect(messages.some((m) => m.startsWith("Subagents: Änderungen in .claude/agents/ auf den Stand vor dem Lauf zurückgesetzt"))).toBe(true);
  }, 90_000);
});
