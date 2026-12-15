import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { ANALYSIS_FILE } from "../src/prompts.js";
import { cloneOf, createStack, git, waitFor, type Stack } from "./stack.js";

const PLUGIN = "@quine/plugin-analyzer-fake";
const ANALYSIS = {
  evidence: [{ key: "e1", claim: "Der Import ignoriert Zeitzonen", confidence: 0.7, coverage: "Import", limits: "nur gelesen", text: "Beschreibung in eigenen Worten" }],
  proposals: [{ title: "Zeitzonen im Import prüfen", body: "Prüfen und testen", priority: 3, evidence: ["e1"] }],
};

interface Seen {
  prompt?: string;
  phase?: string;
  mcp?: AgentTask["mcpServers"];
  dir?: string;
  headBefore?: string;
}

async function runAnalysis(opts: { result?: string | undefined; script?: (ws: Workspace) => void } = {}) {
  const seen: Seen = {};
  const exec = (cmd: string[]): { code: number; stdout: string; stderr: string } => {
    if (cmd.includes("--version")) return { code: 0, stdout: "2.1.330 (Claude Code)\n", stderr: "" };
    if (cmd.includes("status")) return { code: 0, stdout: "", stderr: "" };
    if (cmd[0] === "cat" && cmd[1] === ANALYSIS_FILE) return opts.result === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: opts.result, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  const s: Stack = await createStack({
    server: { maxAttempts: 1 },
    sandbox: { exec },
    agent: {
      script: async function* (t: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        if (t.prompt.includes(ANALYSIS_FILE)) {
          seen.prompt = t.prompt;
          seen.phase = t.phase;
          seen.mcp = t.mcpServers;
          seen.dir = cloneOf(ws);
          seen.headBefore = git(cloneOf(ws), "rev-parse", "HEAD").trim();
          opts.script?.(ws);
        }
        yield { type: "done", ok: true, summary: "fertig" };
      },
    },
  });
  const p = await s.project();
  expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, { "analyzer.enabled": true, "analyzer.provider": PLUGIN })).status).toBe(200);
  expect((await s.api("POST", `/api/projects/${p.id}/analyze`)).status).toBe(202);
  await s.start();
  return { s, projectId: p.id, seen };
}

type Listing = { running: boolean; proposals: { title: string; status: string }[]; evidence: { kind: string; claim: string }[] };
const listing = async (s: Stack, projectId: string): Promise<Listing> => (await s.api<Listing>("GET", `/api/projects/${projectId}/proposals`)).json;
const completes = (s: Stack): { result: { analysis?: unknown } }[] => s.calls("/complete").map((r) => r.body as { result: { analysis?: unknown } });

describe("Analyse-Lauf im Worker (clean-room)", () => {
  it("startet den Agent mit englischem Prompt und nur dem MCP-Server des Analyzers; meldet analysis.json roh; der Server legt Vorschläge an, nie Aufgaben", async () => {
    const hostFile = JSON.stringify({ evidence: [], proposals: [{ title: "HOST" }] });
    const { s, projectId, seen } = await runAnalysis({
      result: JSON.stringify(ANALYSIS),
      script: (ws) => {
        mkdirSync(join(cloneOf(ws), ".quine"), { recursive: true });
        writeFileSync(join(cloneOf(ws), ".quine/analysis.json"), hostFile);
      },
    });
    await waitFor(async () => (await listing(s, projectId)).proposals.length === 1, 20000, "Vorschlag nach dem Lauf");
    expect(seen.phase).toBe("analyze");
    expect(seen.prompt).toContain("Mode: CLEAN-ROOM");
    expect(seen.prompt).toContain("You may ONLY READ");
    expect(seen.mcp).toEqual({ analyzer: { kind: "stdio", command: "analyzer-fake-mcp", args: ["--mode", "clean-room"], tools: ["@read"] } });
    // gelesen mit ws.exec, nie über den Host-Pfad; roh gemeldet
    expect(s.sandbox.execCalls.filter((c) => c.cmd[0] === "cat" && c.cmd[1] === ANALYSIS_FILE)).toHaveLength(1);
    expect(completes(s).find((b) => b.result.analysis !== undefined)?.result.analysis).toEqual(ANALYSIS);
    const view = await listing(s, projectId);
    expect(view.proposals).toEqual([{ ...view.proposals[0], title: "Zeitzonen im Import prüfen", status: "proposed" }]);
    expect(view.evidence).toMatchObject([{ kind: "note", claim: "Der Import ignoriert Zeitzonen" }]);
    expect((await s.api<unknown[]>("GET", "/api/tasks")).json).toEqual([]);
  });

  it("nur lesend: Dateien und Commit des Agenten werden verworfen, nichts wird gepusht", async () => {
    const { s, projectId, seen } = await runAnalysis({
      result: JSON.stringify(ANALYSIS),
      script: (ws) => {
        const dir = cloneOf(ws);
        writeFileSync(join(dir, "neu.ts"), "// neu\n");
        git(dir, "add", "-A");
        git(dir, "commit", "--quiet", "-m", "Agent committet selbst");
        writeFileSync(join(dir, "mehr.ts"), "// ohne Commit\n");
      },
    });
    await waitFor(async () => (await listing(s, projectId)).proposals.length === 1, 20000, "Vorschlag");
    expect(git(seen.dir!, "rev-parse", "HEAD").trim()).toBe(seen.headBefore);
    expect(git(seen.dir!, "status", "--porcelain").trim()).toBe("");
    expect(s.gitCalls.filter((c) => c.args.includes("push"))).toHaveLength(0);
  });

  it.each([
    ["fehlende Datei", undefined],
    ["ungültiges JSON", "{ nope"],
    ["Array statt Objekt", "[]"],
    ["zu große Datei", JSON.stringify({ evidence: [], proposals: [], filler: "x".repeat(210_000) })],
  ])("%s: kein analysis-Feld, der Lauf endet ohne Vorschläge", async (_name, content) => {
    const { s, projectId } = await runAnalysis({ result: content });
    await waitFor(async () => !(await listing(s, projectId)).running, 20000, "Lauf beendet");
    expect(completes(s).filter((b) => b.result.analysis !== undefined)).toEqual([]);
    expect((await listing(s, projectId)).proposals).toEqual([]);
  });
});
