import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { Logger } from "@quine/plugin-sdk";
import { afterEach } from "vitest";
import type { ChildLike, StreamRunner } from "../src/process.js";
import { DockerSandboxProvider, IMAGE_REVISION, resolveConfig, type DockerSandboxConfig } from "../src/provider.js";
import { spawnRunner, type CommandRunner, type RunResult } from "../src/runner.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

export function tempDir(prefix = "quine-sbx-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.test",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.test",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await spawnRunner("git", args, { cwd, env: GIT_ENV, timeoutMs: 30_000 });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

/** Legt ein Repo mit einem Commit auf `main` und optional weiteren Branches an. */
export async function makeRepo(branches: string[] = []): Promise<string> {
  const dir = tempDir("quine-sbx-repo-");
  await git(dir, "init", "--quiet", "-b", "main");
  writeFileSync(join(dir, "README.md"), "# Test\n");
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src", "a.txt"), "a\n");
  await git(dir, "add", ".");
  await git(dir, "commit", "--quiet", "-m", "init");
  for (const branch of branches) {
    await git(dir, "checkout", "--quiet", "-b", branch);
    writeFileSync(join(dir, `${branch.replace(/\W/g, "_")}.txt`), `${branch}\n`);
    await git(dir, "add", ".");
    await git(dir, "commit", "--quiet", "-m", `commit auf ${branch}`);
    await git(dir, "checkout", "--quiet", "main");
  }
  return dir;
}

export interface DockerCall {
  args: string[];
}

export type DockerHandler = (args: string[]) => Partial<RunResult> | undefined;

/**
 * Runner, der `git` wirklich ausführt und `docker` nur aufzeichnet. Der Handler kann einzelne
 * Docker-Aufrufe fehlschlagen lassen oder Ausgaben liefern; sonst gelingt alles.
 */
export function fakeDocker(handler: DockerHandler = () => undefined): { runner: CommandRunner; calls: string[][]; commands: string[] } {
  const calls: string[][] = [];
  const runner: CommandRunner = async (file, args, options) => {
    if (file !== "docker") return spawnRunner(file, args, options);
    const list = [...args];
    calls.push(list);
    const custom = handler(list);
    const defaults: RunResult = { code: 0, stdout: "", stderr: "", timedOut: false };
    if (list[0] === "version") defaults.stdout = "27.3.1\n";
    if (list[0] === "inspect") defaults.stdout = "true\n";
    // vorhandenes Standard-Image mit aktuellem Label (sonst gälte es als veraltet und würde neu gebaut)
    if (list[0] === "image" && list[1] === "inspect") defaults.stdout = `${IMAGE_REVISION}\n`;
    return { ...defaults, ...custom };
  };
  return {
    runner,
    calls,
    get commands() {
      return calls.map((c) => c.slice(0, c[0] === "network" || c[0] === "image" ? 2 : 1).join(" "));
    },
  } as { runner: CommandRunner; calls: string[][]; commands: string[] };
}

/** Gefälschter `docker exec -i`-Prozess: Der Test bestimmt, was er ausgibt und wann er endet. */
export class FakeChild extends EventEmitter implements ChildLike {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  stdinData = "";
  signals: string[] = [];
  closed = false;

  constructor(
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {
    super();
    this.stdin.on("data", (d: Buffer) => (this.stdinData += d.toString("utf8")));
  }

  /** Schreibt rohe Bytes nach stdout (ohne Zeilenende, wenn man es nicht mitgibt). */
  out(data: string | Buffer): void {
    this.stdout.write(data);
  }
  err(data: string | Buffer): void {
    this.stderr.write(data);
  }
  /** Beendet den Prozess wie `close`: erst die Ströme, dann das Ereignis. */
  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    setImmediate(() => this.emit("close", code, signal));
  }
  kill(signal?: NodeJS.Signals): boolean {
    this.signals.push(signal ?? "SIGTERM");
    this.exit(null, signal ?? "SIGTERM");
    return true;
  }
}

export interface StreamCall {
  args: string[];
  env: Record<string, string>;
  child: FakeChild;
}

export interface ProviderSetup {
  provider: DockerSandboxProvider;
  workDir: string;
  calls: string[][];
  repo: string;
  /** Alle Aufrufe von `spawn` (docker exec -i) mit ihrem gefälschten Prozess */
  streams: StreamCall[];
  logLines: string[];
}

/** Provider mit Fake-Docker, echtem Git und einem lokalen Test-Repo. */
export async function setupProvider(options: { config?: Partial<DockerSandboxConfig>; handler?: DockerHandler; branches?: string[]; ids?: string[]; readiness?: { attempts: number; delayMs: number }; onSpawn?: (call: StreamCall) => void; killGraceMs?: number; spawnGraceMs?: number; now?: () => number } = {}): Promise<ProviderSetup> {
  const workDir = tempDir("quine-sbx-work-");
  const repo = await makeRepo(options.branches ?? []);
  const fake = fakeDocker(options.handler);
  const ids = [...(options.ids ?? [])];
  const streams: StreamCall[] = [];
  const logLines: string[] = [];
  const log: Logger = {
    debug: (m, d) => void logLines.push(`debug ${m} ${JSON.stringify(d ?? null)}`),
    info: (m, d) => void logLines.push(`info ${m} ${JSON.stringify(d ?? null)}`),
    warn: (m, d) => void logLines.push(`warn ${m} ${JSON.stringify(d ?? null)}`),
    error: (m, d) => void logLines.push(`error ${m} ${JSON.stringify(d ?? null)}`),
  };
  const streamRunner: StreamRunner = (_file, args, o) => {
    const call: StreamCall = { args: [...args], env: { ...(o.env ?? {}) }, child: new FakeChild([...args], { ...(o.env ?? {}) }) };
    streams.push(call);
    options.onSpawn?.(call);
    return call.child;
  };
  const provider = new DockerSandboxProvider(resolveConfig({ workDir, allowLocalRepos: true, cleanupInContainer: "never", ...options.config }), {
    runner: fake.runner,
    streamRunner,
    log,
    ...(options.killGraceMs !== undefined ? { killGraceMs: options.killGraceMs } : {}),
    ...(options.spawnGraceMs !== undefined ? { spawnGraceMs: options.spawnGraceMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.readiness ? { readiness: options.readiness } : {}),
    ...(ids.length > 0 ? { newId: () => ids.shift() ?? "00000000-0000-7000-8000-00000000ffff" } : {}),
  });
  return { provider, workDir, calls: fake.calls, repo, streams, logLines };
}

export const ID1 = "01938a00-0000-7000-8000-000000000001";
export const ID2 = "01938a00-0000-7000-8000-000000000002";
