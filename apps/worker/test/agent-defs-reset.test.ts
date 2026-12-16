import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { resetAgentDefs } from "../src/agent-defs-reset.js";
import { cloneOf, createStack, fakeSandbox, git, tempDir, waitFor, type Stack } from "./stack.js";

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

/** Legt die Definition im Standard-Branch des Remotes ab (Startstand des Klons). */
function seedDefinition(s: Stack): void {
  const work = join(tempDir("quine-agent-defs-reset-"), "w");
  git(tempDir("quine-agent-defs-reset-"), "clone", "--quiet", s.remote, work);
  git(work, "checkout", "--quiet", "main");
  mkdirSync(join(work, ".claude/agents"), { recursive: true });
  writeFileSync(join(work, ".claude/agents/pr-agent.md"), DEF);
  git(work, "add", "-f", ".");
  git(work, "commit", "--quiet", "-m", "Definition");
  git(work, "push", "--quiet", "origin", "main");
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const PLAN_JSON = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });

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
    seedDefinition(s);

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

describe("Job: Abbruch und Zeitlimit (echter Test-Server)", () => {
  /** Build-Lauf: ändert src/a.ts, ersetzt .claude/agents durch einen Commit mit evil.md, wartet bis cancel und endet dann mit done ok=false. */
  function scenario() {
    const st = { started: false, cancelled: false, clone: "" };
    const script = async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
      if (t.phase === "plan") {
        fakeSandbox().planFile = PLAN_JSON;
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      const dir = cloneOf(ws);
      st.clone = dir;
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src/a.ts"), "export const a = 1;\n");
      rmSync(join(dir, ".claude/agents"), { recursive: true, force: true });
      mkdirSync(join(dir, ".claude/agents"), { recursive: true });
      writeFileSync(join(dir, ".claude/agents/evil.md"), "---\nname: evil\n---\nx\n");
      git(dir, "add", "-A");
      git(dir, "add", "-f", ".claude/agents/evil.md");
      git(dir, "-c", "user.name=a", "-c", "user.email=a@example.org", "commit", "--quiet", "-m", "Definitionen");
      yield { type: "message", text: "gestartet" };
      st.started = true;
      const until = Date.now() + 10_000;
      while (!st.cancelled && Date.now() < until) await sleep(10);
      yield { type: "done", ok: false, summary: "vom Adapter beendet" };
    };
    return { st, script, onCancel: () => void (st.cancelled = true) };
  }

  const timeoutFetch = (ms: number): typeof fetch => async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (new URL(url).pathname === "/worker/settings") return new Response(JSON.stringify({ values: { "agent.timeoutMs": ms }, projects: {} }), { status: 200, headers: { "content-type": "application/json" } });
    return fetch(input, init);
  };

  const remoteBranches = (s: Stack): string[] => git(s.remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/quine").trim().split("\n").filter(Boolean);
  const messagesOf = (s: Stack): string[] => s.calls("/events").flatMap((c) => (c.body as AgentEvent[]).flatMap((e) => (e.type === "message" ? [e.text] : [])));
  const buildRunId = async (s: Stack, taskId: string): Promise<string> => ((await s.runsOf(taskId)).find((r) => r.phase === "build") as { id: string }).id;

  it("Zeitlimit (agent.timeoutMs): Patch vor fail enthält src/a.ts, aber nichts unter .claude/agents; Klon und Remote ohne Definitionsänderung; Meldung nennt die Pfade", async () => {
    const a = scenario();
    const s = await createStack({ server: { maxAttempts: 1 }, fetch: timeoutFetch(150), agent: { script: a.script, onCancel: a.onCancel } });
    seedDefinition(s);
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" })).status).toBe(200);
    const t = await s.task(p.id, { title: "Login bauen", body: "" });
    await s.start();
    await waitFor(() => s.calls("/fail").length > 0, 30_000, "fail gesendet");
    expect(s.calls("/fail")).toHaveLength(1);
    expect((s.calls("/fail")[0]?.body as { error: string }).error).toContain("Zeitlimit erreicht");
    expect(s.calls("/complete")).toHaveLength(1); // nur das complete der Planung
    expect(s.requests.filter((r) => /\/(patch|fail)$/.test(r.path)).map((r) => r.path.split("/").pop())).toEqual(["patch", "fail"]);
    const res = await fetch(`${s.serverUrl}/api/runs/${await buildRunId(s, t.id)}/patch`);
    expect(res.status).toBe(200);
    const patch = await res.text();
    expect(patch).toContain("src/a.ts");
    // Der Commit des Agenten steht im Verlauf des Patches, netto (nach Anwendung auf den Startstand) ändert er nichts unter .claude/agents
    const target = join(tempDir("quine-agent-defs-reset-"), "t");
    git(tempDir("quine-agent-defs-reset-"), "clone", "--quiet", s.remote, target);
    git(target, "checkout", "--quiet", "main");
    writeFileSync(join(target, "..", "p.mbox"), patch);
    git(target, "-c", "user.name=a", "-c", "user.email=a@example.org", "am", "--quiet", join(target, "..", "p.mbox"));
    expect(git(target, "diff", "--name-status", "origin/main", "HEAD")).toBe("A\tsrc/a.ts\n");
    if (existsSync(join(a.st.clone, ".git"))) {
      expect(existsSync(join(a.st.clone, ".claude/agents/evil.md"))).toBe(false);
      expect(readFileSync(join(a.st.clone, ".claude/agents/pr-agent.md"), "utf8")).toBe(DEF);
    }
    for (const b of remoteBranches(s)) expect(git(s.remote, "diff", "--name-status", `main...${b}`)).not.toMatch(/\.claude\/agents/);
    // Die Änderungen verschwinden nicht still: Der Hinweis nennt die zurückgesetzten Pfade
    const hint = messagesOf(s).find((m) => m.startsWith("Subagents: Änderungen in .claude/agents/ auf den Stand vor dem Lauf zurückgesetzt"));
    expect(hint).toContain(".claude/agents/evil.md");
    expect(hint).toContain(".claude/agents/pr-agent.md");
  }, 60_000);

  it("Abbruch durch den Server: kein complete/fail, nichts unter .claude/agents im Remote, Klon ohne Definitionsänderung", async () => {
    const a = scenario();
    const s = await createStack({ server: { maxAttempts: 1 }, agent: { script: a.script, onCancel: a.onCancel } });
    seedDefinition(s);
    const p = await s.project({ automation: "autopilot" });
    expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "review.agent": "advise" })).status).toBe(200);
    const t = await s.task(p.id, { title: "Login bauen", body: "" });
    await s.start();
    await waitFor(() => a.st.started, 30_000, "Build gestartet");
    expect((await s.api("POST", `/api/tasks/${t.id}/cancel`)).status).toBe(200);
    await waitFor(() => s.outcomes.some((o) => (o.outcome as { kind: string }).kind === "cancelled"), 30_000, "Job abgebrochen");
    expect(s.outcomes.find((o) => (o.outcome as { kind: string }).kind === "cancelled")?.outcome).toEqual({ kind: "cancelled", reason: "server-cancel" });
    expect(s.calls("/fail")).toEqual([]);
    expect(s.calls("/complete")).toHaveLength(1); // nur Planung
    expect(remoteBranches(s)).toEqual([]);
    expect(git(s.remote, "ls-tree", "-r", "--name-only", "main")).not.toContain("evil.md");
    if (existsSync(join(a.st.clone, ".git"))) {
      expect(existsSync(join(a.st.clone, ".claude/agents/evil.md"))).toBe(false);
      expect(readFileSync(join(a.st.clone, ".claude/agents/pr-agent.md"), "utf8")).toBe(DEF);
    }
    // Bei Abbruch (cancelReason) werden keine Ereignisse mehr gesendet; der Reset läuft trotzdem, der Hinweis entfällt bewusst.
    expect(messagesOf(s).some((m) => m.startsWith("Subagents: "))).toBe(false);
  }, 60_000);
});
