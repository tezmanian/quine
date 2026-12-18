import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentEvent, AgentTask, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { StreamTranslator, type FinishInfo } from "../src/translate.js";
import { GUARD_SCRIPT_SHA256 } from "../src/subagent-guard.js";

const here = dirname(fileURLToPath(import.meta.url));
export const fixturePath = (name: string): string => join(here, "fixtures", `${name}.jsonl`);

export function fixtureLines(name: string): string[] {
  return readFileSync(fixturePath(name), "utf8").replace(/\r\n/g, "\n").split("\n").filter((l, i, all) => !(l === "" && i === all.length - 1));
}

/** Git für Test-Repos, unabhängig von der Git-Konfiguration des Rechners. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.test",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.test",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const { stdout } = await promisify(execFile)("git", args, { cwd, env, encoding: "utf8" });
  return stdout;
}

export const RUN_ID = "0197a8a0-1111-7222-8333-444455556666";
export const WORKSPACE = "/workspace";

/** Übersetzt einen Fixture-Stream; `finish` wird nur angehängt, wenn der Stream kein `done` geliefert hat. */
export function translate(name: string, finish: FinishInfo = { exitCode: 0, stderr: "", cancelled: false }): { events: AgentEvent[]; translator: StreamTranslator } {
  const translator = new StreamTranslator({ workspace: WORKSPACE, redact: (t) => t });
  const events: AgentEvent[] = [];
  for (const line of fixtureLines(name)) events.push(...translator.feed(line));
  events.push(...translator.finish(finish));
  return { events, translator };
}

export const task = (over: Partial<AgentTask> = {}): AgentTask => ({
  runId: RUN_ID,
  phase: "build",
  prompt: "Lege README-test.md mit einem Satz an.",
  mcpServers: {},
  ...over,
});

// ---------------------------------------------------------------------------
// Gefälschter Prozess und gefälschte Sandbox
// ---------------------------------------------------------------------------

/** Ein Prozess, dessen Ausgabe der Test Zeile für Zeile steuert. */
export class FakeProcess implements SpawnedProcess {
  private queue: string[] = [];
  private waiter: (() => void) | undefined;
  private ended = false;
  private errText = "";
  private resolveWait!: (r: { code: number }) => void;
  private readonly waiting = new Promise<{ code: number }>((resolve) => (this.resolveWait = resolve));
  killed = 0;
  /** Was die Sandbox bei kill() tut; Standard: Prozess endet mit 143 */
  onKill: () => void = () => this.end(143);

  readonly lines: AsyncIterable<string> = {
    [Symbol.asyncIterator]: () => ({
      next: async (): Promise<IteratorResult<string>> => {
        for (;;) {
          const line = this.queue.shift();
          if (line !== undefined) return { value: line, done: false };
          if (this.ended) return { value: undefined, done: true };
          await new Promise<void>((resolve) => (this.waiter = resolve));
        }
      },
    }),
  };

  constructor(
    readonly cmd: string[],
    readonly opts: { env?: Record<string, string>; stdin?: string; timeoutMs?: number },
  ) {}

  push(...lines: string[]): this {
    this.queue.push(...lines);
    this.wake();
    return this;
  }
  stderrAdd(text: string): this {
    this.errText += text;
    return this;
  }
  end(code: number): this {
    if (this.ended) return this;
    this.ended = true;
    this.resolveWait({ code });
    this.wake();
    return this;
  }
  private wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  stderr(): string {
    return this.errText;
  }
  wait(): Promise<{ code: number }> {
    return this.waiting;
  }
  /** Wie das echte `kill()`: nach dem Ende des Prozesses wirkungslos, sonst genau ein Signal. */
  async kill(): Promise<void> {
    if (this.ended || this.killRequested) return;
    this.killRequested = true;
    this.killed += 1;
    this.onKill();
  }
  private killRequested = false;
}

export interface ExecCall {
  cmd: string[];
  opts?: { timeoutMs?: number } | undefined;
}

export type ExecResult = { code: number; stdout: string; stderr: string };

/** Sandbox, die jeden Aufruf aufzeichnet und deren Antworten der Test bestimmt. */
export class FakeWorkspace implements Workspace {
  path = WORKSPACE;
  branch = "quine/test";
  execCalls: ExecCall[] = [];
  spawns: FakeProcess[] = [];
  /** Dateien in `.claude/agents` des Arbeitsbaums (`undefined`: Ordner fehlt, Standard); Tests zu Subagents setzen z. B. `["pr-agent.md"]` */
  worktreeAgents: string[] | undefined = undefined;
  /** Wohin das Plugin den Ordner verschoben hat (Konfigurationsverzeichnis) */
  hiddenAgents: string[] | undefined;
  /** Das Ausblenden schlägt fehl (Exitcode 1) */
  hideFails = false;
  /** Das Zurücklegen schlägt fehl (Exitcode 1) */
  restoreFails = false;
  /** Zustand von `.claude/agents` zu jedem Start eines Prozesses (zeigt, was `claude` sah) */
  agentsSeenBySpawn: Array<string[] | undefined> = [];
  /** Antwort auf exec (außer Aus- und Einblenden von `.claude/agents`, das nachgebildet wird); Standard: `mktemp` liefert ein Verzeichnis, alles andere gelingt */
  execHandler: (cmd: string[]) => ExecResult | Promise<ExecResult> = (cmd) => {
    if (cmd[0] === "mktemp") return { code: 0, stdout: "/tmp/quine-claude-aB3dEf\n", stderr: "" };
    // Unverändert wirkender Subagent-Wächter (Integritätsprüfung nach dem Lauf)
    if (cmd[0] === "sha256sum") return { code: 0, stdout: `${GUARD_SCRIPT_SHA256}  ${cmd[2] ?? ""}\n`, stderr: "" };
    if (cmd[0] === "cat" && cmd[2]?.endsWith("/state/counter.json")) return { code: 0, stdout: '{"pending":0,"running":[]}', stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };

  private agentsScript(cmd: string[]): ExecResult {
    if (cmd[2]?.includes("echo present")) {
      if (this.hideFails) return { code: 1, stdout: "", stderr: "mv: Fehler" };
      if (this.worktreeAgents === undefined) return { code: 0, stdout: "absent\n", stderr: "" };
      this.hiddenAgents = this.worktreeAgents;
      this.worktreeAgents = undefined;
      return { code: 0, stdout: `present\n${this.hiddenAgents.join("\n")}\n`, stderr: "" };
    }
    if (this.restoreFails) return { code: 1, stdout: "", stderr: "rm: Fehler" };
    // Unbestätigtes Handle ohne verschobenes Original: Das Verschieben lief nicht, der Ordner bleibt unberührt
    if (cmd[9] === "yes" && this.hiddenAgents === undefined) return { code: 0, stdout: "no\n", stderr: "" };
    const changed = this.worktreeAgents !== undefined;
    if (this.hiddenAgents !== undefined) this.worktreeAgents = this.hiddenAgents;
    this.hiddenAgents = undefined;
    return { code: 0, stdout: changed ? "yes\n" : "no\n", stderr: "" };
  }
  /** Bestimmt, was ein gestarteter Prozess tut; Standard: nichts (der Test steuert ihn über `spawns`) */
  spawnHandler: (proc: FakeProcess) => void = () => undefined;
  spawnError: Error | undefined;

  async exec(cmd: string[], opts?: { timeoutMs?: number }): Promise<ExecResult> {
    this.execCalls.push({ cmd: [...cmd], opts });
    if (cmd[0] === "sh" && cmd[1] === "-c" && cmd.includes(".claude/agents")) return this.agentsScript(cmd);
    return this.execHandler(cmd);
  }

  spawn(cmd: string[], opts: { env?: Record<string, string>; stdin?: string; timeoutMs?: number } = {}): SpawnedProcess {
    if (this.spawnError) throw this.spawnError;
    const proc = new FakeProcess([...cmd], { ...opts });
    this.spawns.push(proc);
    if (cmd[0] === "claude") this.agentsSeenBySpawn.push(this.worktreeAgents);
    // Hilfsprozesse (z. B. cat > mcp.json) enden von selbst
    if (cmd[0] === "sh") queueMicrotask(() => proc.end(0));
    else this.spawnHandler(proc);
    return proc;
  }

  /** Der claude-Prozess (nicht die Hilfsprozesse) */
  get claude(): FakeProcess | undefined {
    return this.spawns.find((p) => p.cmd[0] === "claude");
  }
}

/** Sammelt alle Ereignisse eines Laufs. */
export async function collect(run: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const e of run) events.push(e);
  return events;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wartet, bis `fn` einen Wert liefert (statt fester Wartezeiten). */
export async function until<T>(fn: () => T | undefined, ms = 2000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = fn();
    if (v !== undefined) return v;
    if (Date.now() - start > ms) throw new Error("until: Zeit abgelaufen");
    await sleep(5);
  }
}

/** Workspace über echte Shell im Temp-Ordner: Die Skripte des Plugins laufen wirklich (sh, mv, git). */
export function realWorkspace(path: string): Workspace {
  return {
    path,
    branch: "quine/test",
    exec: async (cmd) => {
      try {
        const { stdout, stderr } = await promisify(execFile)(cmd[0]!, cmd.slice(1), { cwd: path, encoding: "utf8" });
        return { code: 0, stdout, stderr };
      } catch (error) {
        const e = error as { code?: number; stdout?: string; stderr?: string };
        return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    },
    spawn: () => {
      throw new Error("nicht benutzt");
    },
  };
}
