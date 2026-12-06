import { execFile } from "node:child_process";
import type { AgentAdapter, AgentEvent, AgentTask, Id, Logger, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { ArgumentError, buildClaudeArgs, buildEnv, isUuid, mcpConfigJson } from "./args.js";
import { StreamTranslator } from "./translate.js";

export const TOKEN_SECRET = "CLAUDE_CODE_OAUTH_TOKEN";
export const DEFAULT_TIMEOUT_MS = 60 * 60_000;

export interface HostResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
/** Führt ein Programm auf dem Rechner des Workers aus (nur für `detect`). */
export type HostRunner = (file: string, args: string[], options: { timeoutMs: number }) => Promise<HostResult>;

export const nodeHostRunner: HostRunner = (file, args, { timeoutMs }) =>
  new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error === null ? 0 : typeof (error as NodeJS.ErrnoException).code === "number" ? ((error as NodeJS.ErrnoException).code as unknown as number) : null;
      resolve({ code, stdout: String(stdout), stderr: error === null ? String(stderr) : `${String(stderr)}${(error as Error).message}` });
    });
  });

export interface ClaudeCodeDeps {
  /** `PluginContext.secrets`: liefert nur freigegebene Secrets */
  secrets: (name: string) => Promise<string | undefined>;
  log?: Logger | undefined;
  /** Höchstdauer eines Laufs, Standard 1 Stunde */
  timeoutMs?: number | undefined;
  hostRun?: HostRunner | undefined;
}

interface RunEntry {
  proc?: SpawnedProcess;
  cancelled: boolean;
}

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * `AgentAdapter` für die Claude-Code-CLI (`claude -p --output-format stream-json`, Entscheidung 0008).
 * `claude` läuft **in der Sandbox** (`ws.spawn`), nie auf dem Rechner des Workers. Die Anmeldung ist das
 * langlebige Abo-Token `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`), das nur diesem Prozess als
 * Umgebungsvariable mitgegeben wird; der Anmeldeordner des Hosts wird nicht benutzt.
 */
export class ClaudeCodeAdapter implements AgentAdapter {
  readonly id = "claude-code";
  private readonly runs = new Map<Id, RunEntry>();
  private readonly log: Logger;
  private readonly timeoutMs: number;
  private readonly hostRun: HostRunner;

  constructor(private readonly deps: ClaudeCodeDeps) {
    this.log = deps.log ?? quiet;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.hostRun = deps.hostRun ?? nodeHostRunner;
  }

  /**
   * Prüft `claude --version` (auf dem Rechner des Workers) und ob das Token gesetzt ist. Das Token wird
   * dafür nur auf „gesetzt“ geprüft, nie ausgegeben oder gespeichert. Ohne Token ist `auth` `none`.
   */
  async detect(): Promise<{ installed: boolean; version?: string; auth: "subscription" | "apikey" | "none" }> {
    const result = await this.hostRun("claude", ["--version"], { timeoutMs: 10_000 }).catch(() => undefined);
    const version = result?.code === 0 ? /(\d+\.\d+\.\d+)/.exec(result.stdout)?.[1] : undefined;
    const hasToken = await this.hasToken();
    return {
      installed: result?.code === 0,
      ...(version === undefined ? {} : { version }),
      auth: hasToken ? "subscription" : "none",
    };
  }

  private async hasToken(): Promise<boolean> {
    try {
      const value = await this.deps.secrets(TOKEN_SECRET);
      return value !== undefined && value !== "";
    } catch {
      return false;
    }
  }

  async *run(task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    let redact = (text: string): string => scrub(text, undefined);
    const translator = new StreamTranslator({ workspace: ws.path, redact: (t) => redact(t) });
    const entry: RunEntry = { cancelled: false };
    let configDir: string | undefined;
    let proc: SpawnedProcess | undefined;
    const failed = (summary: string): AgentEvent => ({ type: "done", ok: false, summary: redact(summary) });

    try {
      if (!isUuid(task.runId)) return void (yield failed("runId ist keine UUID (wird als --session-id gebraucht)"));
      if (task.prompt.trim() === "") return void (yield failed("Der Prompt ist leer"));
      if (this.runs.has(task.runId)) return void (yield failed(`Lauf ${task.runId} läuft bereits`));
      this.runs.set(task.runId, entry);

      const token = await this.deps.secrets(TOKEN_SECRET).catch(() => undefined);
      if (token === undefined || token === "") {
        return void (yield failed(`${TOKEN_SECRET} ist nicht gesetzt (claude setup-token, Ablage in QUINE_DATA_DIR/.env)`));
      }
      redact = (text) => scrub(text, token);

      configDir = await makeConfigDir(ws);
      const servers = Object.keys(task.mcpServers).length;
      const mcpConfig = servers === 0 ? mcpConfigJson({}) : await writeMcpConfig(ws, configDir, mcpConfigJson(task.mcpServers));
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      const args = buildClaudeArgs(task, mcpConfig);
      this.log.info("Claude-Code-Lauf startet", { runId: task.runId, phase: task.phase, mcpServers: servers, model: task.model, effort: task.effort });
      proc = ws.spawn(["claude", ...args], { env: buildEnv(token, configDir), stdin: task.prompt, timeoutMs: this.timeoutMs });
      entry.proc = proc;

      let initLogged = false;
      for await (const line of proc.lines) {
        for (const event of translator.feed(line)) yield event;
        if (!initLogged && translator.version !== undefined) {
          initLogged = true;
          this.log.info("claude gestartet", { runId: task.runId, version: translator.version, model: translator.model });
        }
      }
      const { code } = await proc.wait();
      for (const event of translator.finish({ exitCode: code, stderr: redact(proc.stderr()), cancelled: entry.cancelled })) yield event;
    } catch (error) {
      const message = error instanceof ArgumentError || error instanceof Error ? error.message : String(error);
      this.log.warn("Claude-Code-Lauf fehlgeschlagen", { runId: task.runId, message: redact(message) });
      if (!translator.finished) yield failed(`Fehler beim Start oder Lauf: ${message}`);
    } finally {
      this.runs.delete(task.runId);
      // Ein Verbraucher, der früher aufhört, lässt den Prozess nicht weiterlaufen.
      if (proc) await proc.kill().catch(() => undefined);
      if (configDir) await ws.exec(["rm", "-rf", "--", configDir], { timeoutMs: 30_000 }).catch(() => undefined);
    }
  }

  /** Beendet den laufenden Prozess über `kill()` (SIGTERM, nach 5 s SIGKILL); `run` meldet danach `done` mit `ok: false`. */
  async cancel(runId: Id): Promise<void> {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.cancelled = true;
    await entry.proc?.kill();
  }
}

/** Frisches Konfigurationsverzeichnis auf tmpfs (`/tmp` der Sandbox), nur für diesen Lauf lesbar. */
async function makeConfigDir(ws: Workspace): Promise<string> {
  const r = await ws.exec(["mktemp", "-d", "/tmp/quine-claude-XXXXXX"], { timeoutMs: 30_000 });
  const dir = r.stdout.trim();
  if (r.code !== 0 || !/^\/tmp\/quine-claude-[A-Za-z0-9]{6}$/.test(dir)) {
    throw new Error(`Konfigurationsverzeichnis konnte nicht angelegt werden: ${r.stderr.trim().slice(0, 200) || `Code ${r.code}`}`);
  }
  return dir;
}

/**
 * Schreibt die MCP-Konfiguration in eine Datei im Konfigurationsverzeichnis. Sie kann Umgebungswerte
 * der Server enthalten (z. B. Tokens) und gehört deshalb über stdin in den Container, nicht auf die
 * Befehlszeile (die auf dem Host in der Prozessliste stünde).
 */
async function writeMcpConfig(ws: Workspace, dir: string, json: string): Promise<string> {
  const path = `${dir}/mcp.json`;
  const writer = ws.spawn(["sh", "-c", 'umask 077; cat > "$1"', "sh", path], { stdin: json, timeoutMs: 30_000 });
  const { code } = await writer.wait();
  if (code !== 0) throw new Error(`MCP-Konfiguration konnte nicht geschrieben werden: ${writer.stderr().trim().slice(0, 200)}`);
  return path;
}

/** Entfernt das Token und alles, was wie ein Anthropic-Token aussieht, aus Text, der nach außen geht. */
export function scrub(text: string, token: string | undefined): string {
  let out = token === undefined || token === "" ? text : text.split(token).join("***");
  out = out.replace(/sk-ant-[A-Za-z0-9_-]{8,}/g, "***");
  return out;
}
