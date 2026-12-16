import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { deletedAgentPaths, resetDeletedAgentDefs } from "../src/agent-defs-reset.js";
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

describe("deletedAgentPaths", () => {
  it("nur Löschungen unter .claude/agents", () => {
    expect(deletedAgentPaths(" D .claude/agents/a.md\0D  .claude/agents/b.md\0 M .claude/agents/c.md\0 D src/x.ts\0?? .claude/agents/d.md\0")).toEqual([".claude/agents/a.md", ".claude/agents/b.md"]);
    expect(deletedAgentPaths("")).toEqual([]);
  });
});

describe("resetDeletedAgentDefs (echtes Git-Repo)", () => {
  it("Löschung (Plugin hat nicht zurückgelegt) wird aus HEAD zurückgesetzt, der Arbeitsbaum ist danach sauber", async () => {
    const dir = repo();
    rmSync(join(dir, ".claude/agents"), { recursive: true });
    expect(git(dir, "status", "--porcelain")).toContain(" D .claude/agents/pr-agent.md");
    expect(await resetDeletedAgentDefs(ws(dir))).toEqual([".claude/agents/pr-agent.md"]);
    expect(git(dir, "status", "--porcelain")).toBe("");
  });

  it("nichts gelöscht: nichts zu tun; Änderungen anderer Art bleiben sichtbar (nicht still verworfen, nicht still durchgereicht)", async () => {
    const dir = repo();
    expect(await resetDeletedAgentDefs(ws(dir))).toEqual([]);
    writeFileSync(join(dir, ".claude/agents/pr-agent.md"), "geändert\n");
    writeFileSync(join(dir, ".claude/agents/neu.md"), "neu\n");
    expect(await resetDeletedAgentDefs(ws(dir))).toEqual([]);
    expect(git(dir, "status", "--porcelain")).toContain("M .claude/agents/pr-agent.md");
  });

  it("Löschung außerhalb von .claude/agents bleibt; Git-Fehler wirft nie", async () => {
    const dir = repo();
    rmSync(join(dir, "README.md"));
    expect(await resetDeletedAgentDefs(ws(dir))).toEqual([]);
    expect(git(dir, "status", "--porcelain")).toContain(" D README.md");
    expect(await resetDeletedAgentDefs({ exec: async () => Promise.reject(new Error("weg")) })).toEqual([]);
    expect(await resetDeletedAgentDefs({ exec: async () => ({ code: 128, stdout: "", stderr: "fatal" }) })).toEqual([]);
  });
});

describe("Job: Klon nach Abbruch des Adapters ohne Wiederherstellung (echter Test-Server)", () => {
  it("fehlt .claude/agents nach dem Lauf, landet keine Löschung im Branch", async () => {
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
          rmSync(join(cloneOf(ws), ".claude/agents"), { recursive: true, force: true });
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
    expect(diff).not.toMatch(/^D\s+\.claude\/agents/m);
    for (const c of s.calls("/events")) for (const e of c.body as AgentEvent[]) if (e.type === "message") messages.push(e.text);
    expect(messages.some((m) => m.startsWith("Subagents: gelöschte Definitionen in .claude/agents/ aus HEAD zurückgesetzt"))).toBe(true);
  }, 90_000);
});
