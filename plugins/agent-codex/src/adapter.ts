import type { AgentAdapter, AgentEvent, AgentTask, Id, Logger, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { ArgumentError, buildCodexArgs, buildEnv, mcpConfigToml } from "./args.js";
import { StreamTranslator } from "./translate.js";

/** Inhalt von `auth.json` (aus `codex login`, ChatGPT-Abo) als ein Secret, z. B. einzeilig in QUINE_DATA_DIR/.env */
export const AUTH_SECRET = "CODEX_AUTH_JSON";
/** Harte Obergrenze eines Laufs (4 h); das übliche Zeitlimit `agent.timeoutMs` erzwingt der Worker selbst */
export const DEFAULT_TIMEOUT_MS = 4 * 60 * 60_000;
/** Version der CLI im Image der Sandbox (`ARG CODEX_VERSION` im Dockerfile von plugins/sandbox-docker) */
export const DEFAULT_IMAGE_VERSION = "0.174.0";

export interface CodexDeps {
  /** `PluginContext.secrets`: liefert nur freigegebene Secrets */
  secrets: (name: string) => Promise<string | undefined>;
  log?: Logger | undefined;
  timeoutMs?: number | undefined;
  imageVersion?: string | undefined;
}

interface RunEntry {
  proc?: SpawnedProcess;
  cancelled: boolean;
}

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };

/**
 * `AgentAdapter` für die OpenAI-Codex-CLI (`codex exec --json`). `codex` läuft **in der Sandbox** (`ws.spawn`).
 * Die Anmeldung ist eine **Kopie** der `auth.json` des Abos (Secret `CODEX_AUTH_JSON`), die je Lauf in ein frisches
 * CODEX_HOME auf tmpfs geschrieben und danach gelöscht wird. Der Anmeldeordner des Hosts wird nie eingehängt; rotiert die CLI
 * das Token in der Sandbox, bleibt das Original unverändert (Risiko: siehe VERIFIED.md, „Token-Rotation“).
 */
export class CodexAdapter implements AgentAdapter {
  readonly id = "codex";
  private readonly runs = new Map<Id, RunEntry>();
  private readonly log: Logger;
  private readonly timeoutMs: number;
  readonly imageVersion: string;

  constructor(private readonly deps: CodexDeps) {
    this.log = deps.log ?? quiet;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.imageVersion = deps.imageVersion ?? DEFAULT_IMAGE_VERSION;
  }

  /** `installed` heißt: das Sandbox-Image enthält `codex` (der Worker prüft die Version) und die Anmeldung ist gesetzt. */
  async detect(): Promise<{ installed: boolean; version?: string; auth: "subscription" | "apikey" | "none" }> {
    const auth = await this.deps.secrets(AUTH_SECRET).catch(() => undefined);
    return auth !== undefined && auth !== "" ? { installed: true, version: this.imageVersion, auth: "subscription" } : { installed: false, auth: "none" };
  }

  async *run(task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    let redact = (text: string): string => scrub(text, undefined);
    const translator = new StreamTranslator({ workspace: ws.path, redact: (t) => redact(t), model: task.model });
    const entry: RunEntry = { cancelled: false };
    let home: string | undefined;
    let proc: SpawnedProcess | undefined;
    // Nur der Lauf, der den Eintrag angelegt hat, räumt ihn auf (ein abgelehnter doppelter Lauf darf den laufenden nicht aushängen)
    let registered = false;
    const failed = (summary: string): AgentEvent => ({ type: "done", ok: false, summary: redact(summary) });

    try {
      if (task.prompt.trim() === "") return void (yield failed("Der Prompt ist leer"));
      if (this.runs.has(task.runId)) return void (yield failed(`Lauf ${task.runId} läuft bereits`));
      this.runs.set(task.runId, entry);
      registered = true;

      const auth = await this.deps.secrets(AUTH_SECRET).catch(() => undefined);
      if (auth === undefined || auth === "") {
        return void (yield failed(`${AUTH_SECRET} ist nicht gesetzt (auth.json aus codex login, Ablage in QUINE_DATA_DIR/.env)`));
      }
      if (!isJsonObject(auth)) return void (yield failed(`${AUTH_SECRET} ist kein JSON-Objekt (Inhalt von auth.json erwartet)`));
      const mcpSecrets = secretValuesOf(task.mcpServers);
      const authSecrets = tokensOf(auth);
      redact = (text) => scrubAll(scrub(text, auth), [...authSecrets, ...mcpSecrets]);

      // Argumente und Konfiguration zuerst prüfen: ein ungültiges Modell soll nichts in der Sandbox anlegen
      const args = buildCodexArgs(task, ws.path);
      const mcp = mcpConfigToml(task.mcpServers);
      for (const s of mcp.skipped) yield { type: "message", text: `MCP ${s.name}: nicht übergeben (${s.reason})` };
      if ((task as AgentTask & { subagents?: unknown }).subagents !== undefined) yield { type: "message", text: "Subagents: vom Plugin nicht unterstützt" };
      if (task.skills !== undefined && task.skills.mode !== "none") yield { type: "message", text: "Skills: vom Plugin nicht unterstützt, ignoriert" };

      home = await makeHome(ws);
      await writeFile(ws, `${home}/auth.json`, auth);
      if (mcp.toml !== "") await writeFile(ws, `${home}/config.toml`, mcp.toml);
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      this.log.info("Codex-Lauf startet", { runId: task.runId, phase: task.phase, mcpServers: Object.keys(task.mcpServers).length, model: task.model, effort: task.effort });
      proc = ws.spawn(["codex", ...args], { env: buildEnv(home), stdin: task.prompt, timeoutMs: this.timeoutMs });
      entry.proc = proc;

      for await (const line of proc.lines) for (const event of translator.feed(line)) yield event;
      const { code } = await proc.wait();
      for (const event of translator.finish({ exitCode: code, stderr: redact(proc.stderr()), cancelled: entry.cancelled })) yield event;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn("Codex-Lauf fehlgeschlagen", { runId: task.runId, message: redact(message), argument: error instanceof ArgumentError });
      if (!translator.finished) yield failed(`Fehler beim Start oder Lauf: ${message}`);
    } finally {
      if (registered) this.runs.delete(task.runId);
      if (proc) await proc.kill().catch(() => undefined);
      // Die Anmeldekopie muss weg, auch nach Abbruch und Fehler
      if (home) await ws.exec(["rm", "-rf", "--", home], { timeoutMs: 30_000 }).catch(() => undefined);
    }
  }

  /** Beendet den laufenden Prozess über `kill()`; `run` meldet danach `done` mit `ok: false`. */
  async cancel(runId: Id): Promise<void> {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.cancelled = true;
    await entry.proc?.kill();
  }
}

/** Frisches CODEX_HOME auf tmpfs (`/tmp` der Sandbox), nur für diesen Lauf lesbar. */
async function makeHome(ws: Workspace): Promise<string> {
  const r = await ws.exec(["mktemp", "-d", "/tmp/quine-codex-XXXXXX"], { timeoutMs: 30_000 });
  const dir = r.stdout.trim();
  if (r.code !== 0 || !/^\/tmp\/quine-codex-[A-Za-z0-9]{6}$/.test(dir)) {
    throw new Error(`CODEX_HOME konnte nicht angelegt werden: ${r.stderr.trim().slice(0, 200) || `Code ${r.code}`}`);
  }
  return dir;
}

/** Schreibt eine Datei (Modus 600) über stdin, nie über die Befehlszeile (die auf dem Host in der Prozessliste stünde). */
async function writeFile(ws: Workspace, path: string, content: string): Promise<void> {
  const writer = ws.spawn(["sh", "-c", 'umask 077; cat > "$1"', "sh", path], { stdin: content, timeoutMs: 30_000 });
  const { code } = await writer.wait();
  if (code !== 0) throw new Error(`Datei in CODEX_HOME konnte nicht geschrieben werden: ${writer.stderr().trim().slice(0, 200)}`);
}

function isJsonObject(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

/** Alle Zeichenketten (Tokens) aus `auth.json`, die nicht in Text nach außen gelangen dürfen */
function tokensOf(auth: string): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.length >= 16) out.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  try {
    walk(JSON.parse(auth));
  } catch {
    // schon geprüft
  }
  return [...out].sort((x, y) => y.length - x.length);
}

/** Entfernt die Anmeldung und alles, was wie ein Token (JWT, API-Schlüssel) aussieht, aus Text, der nach außen geht. */
export function scrub(text: string, auth: string | undefined): string {
  let out = auth === undefined || auth === "" ? text : text.split(auth).join("***");
  if (auth !== undefined && auth !== "") for (const t of tokensOf(auth)) out = out.split(t).join("***");
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, "***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{16,}/g, "***");
  return out;
}

/** Werte aus Umgebung und Kopfzeilen der MCP-Server, die aus Text nach außen verschwinden müssen (kurze Werte wie "1" bleiben) */
function secretValuesOf(servers: AgentTask["mcpServers"]): string[] {
  const out = new Set<string>();
  for (const server of Object.values(servers)) {
    const values = server.kind === "http" ? Object.values(server.headers ?? {}) : Object.values(server.env ?? {});
    for (const v of values) {
      if (v.length >= 8) out.add(v);
      const bearer = /^(?:Bearer|Basic|Token)\s+(.+)$/i.exec(v);
      if (bearer?.[1] !== undefined && bearer[1].length >= 8) out.add(bearer[1]);
    }
  }
  return [...out].sort((x, y) => y.length - x.length);
}

function scrubAll(text: string, values: readonly string[]): string {
  let out = text;
  for (const v of values) out = out.split(v).join("***");
  return out;
}
