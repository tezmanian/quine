import type { AgentAdapter, AgentEvent, AgentTask, Id, Logger, SpawnedProcess, Workspace } from "@quine/plugin-sdk";
import { ArgumentError, buildEnv, buildGeminiArgs, buildSettings } from "./args.js";
import { StreamTranslator } from "./translate.js";

/** Inhalt von `~/.gemini/oauth_creds.json` (Google-Konto, nach der Anmeldung der CLI) als ein Secret, z. B. einzeilig in QUINE_DATA_DIR/.env. Bevorzugter Weg. */
export const OAUTH_SECRET = "GEMINI_OAUTH_CREDS_JSON";
/** API-Schlüssel (Google AI Studio): Rückfall, wenn keine Konto-Anmeldung hinterlegt ist */
export const API_KEY_SECRET = "GEMINI_API_KEY";
/** Harte Obergrenze eines Laufs (4 h); das übliche Zeitlimit `agent.timeoutMs` erzwingt der Worker selbst */
export const DEFAULT_TIMEOUT_MS = 4 * 60 * 60_000;
/** Version der CLI im Image der Sandbox. Annahme, nicht belegt (VERIFIED.md); das Image gehört zu Baustein C. */
export const DEFAULT_IMAGE_VERSION = "0.20.0";

export interface GeminiDeps {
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
const set = (v: string | undefined): v is string => v !== undefined && v !== "";

/**
 * `AgentAdapter` für die Gemini CLI (`gemini --output-format stream-json --yolo`). `gemini` läuft **in der Sandbox** (`ws.spawn`).
 *
 * Anmeldung (Entscheidung 0046): bevorzugt die zwischengespeicherten Google-Konto-Anmeldedaten (Secret `GEMINI_OAUTH_CREDS_JSON`),
 * je Lauf per stdin in ein frisches Home auf tmpfs geschrieben und danach gelöscht; sonst der API-Schlüssel (`GEMINI_API_KEY`)
 * nur als Umgebungsvariable des Prozesses. Ob die Konto-Anmeldung headless trägt, ist nicht belegt (VERIFIED.md).
 */
export class GeminiAdapter implements AgentAdapter {
  readonly id = "gemini";
  private readonly runs = new Map<Id, RunEntry>();
  private readonly log: Logger;
  private readonly timeoutMs: number;
  readonly imageVersion: string;

  constructor(private readonly deps: GeminiDeps) {
    this.log = deps.log ?? quiet;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.imageVersion = deps.imageVersion ?? DEFAULT_IMAGE_VERSION;
  }

  /** `installed` heißt: das Sandbox-Image enthält `gemini` (der Worker prüft die Version) und eine Anmeldung ist gesetzt. */
  async detect(): Promise<{ installed: boolean; version?: string; auth: "subscription" | "apikey" | "none" }> {
    const oauth = await this.deps.secrets(OAUTH_SECRET).catch(() => undefined);
    if (set(oauth)) return { installed: true, version: this.imageVersion, auth: "subscription" };
    const key = await this.deps.secrets(API_KEY_SECRET).catch(() => undefined);
    return set(key) ? { installed: true, version: this.imageVersion, auth: "apikey" } : { installed: false, auth: "none" };
  }

  async *run(task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
    let redact = (text: string): string => scrub(text, []);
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

      const oauth = await this.deps.secrets(OAUTH_SECRET).catch(() => undefined);
      const apiKey = set(oauth) ? undefined : await this.deps.secrets(API_KEY_SECRET).catch(() => undefined);
      const mcpSecrets = secretValuesOf(task.mcpServers);
      redact = (text) => scrubAll(scrub(text, [oauth, apiKey]), mcpSecrets);
      if (!set(oauth) && !set(apiKey)) {
        return void (yield failed(`Weder ${OAUTH_SECRET} noch ${API_KEY_SECRET} ist gesetzt (Ablage in QUINE_DATA_DIR/.env)`));
      }
      if (set(oauth) && !isJsonObject(oauth)) return void (yield failed(`${OAUTH_SECRET} ist kein JSON-Objekt (Inhalt von oauth_creds.json erwartet)`));

      // Argumente und Konfiguration zuerst prüfen: ein ungültiges Modell soll nichts in der Sandbox anlegen
      const args = buildGeminiArgs(task, ws.path);
      const config = buildSettings(task.mcpServers, set(oauth) ? "oauth-personal" : "gemini-api-key");
      for (const s of config.skipped) yield { type: "message", text: `MCP ${s.name}: nicht übergeben (${s.reason})` };
      if ((task as AgentTask & { subagents?: unknown }).subagents !== undefined) yield { type: "message", text: "Subagents: vom Plugin nicht unterstützt" };
      if (task.skills !== undefined && task.skills.mode !== "none") yield { type: "message", text: "Skills: vom Plugin nicht unterstützt, ignoriert" };
      if (task.effort !== undefined) yield { type: "message", text: "effort: vom Plugin nicht unterstützt, ignoriert" };

      home = await makeHome(ws);
      await writeFile(ws, `${home}/.gemini/settings.json`, JSON.stringify(config.settings));
      if (set(oauth)) await writeFile(ws, `${home}/.gemini/oauth_creds.json`, oauth);
      if (entry.cancelled) return void (yield failed("Lauf abgebrochen"));

      this.log.info("Gemini-Lauf startet", { runId: task.runId, phase: task.phase, auth: set(oauth) ? "account" : "apikey", mcpServers: config.count, model: task.model });
      proc = ws.spawn(["gemini", ...args], { env: buildEnv(home, apiKey), stdin: task.prompt, timeoutMs: this.timeoutMs });
      entry.proc = proc;

      for await (const line of proc.lines) for (const event of translator.feed(line)) yield event;
      const { code } = await proc.wait();
      for (const event of translator.finish({ exitCode: code, stderr: redact(proc.stderr()), cancelled: entry.cancelled })) yield event;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log.warn("Gemini-Lauf fehlgeschlagen", { runId: task.runId, message: redact(message), argument: error instanceof ArgumentError });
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

/** Frisches Home auf tmpfs (`/tmp` der Sandbox), nur für diesen Lauf lesbar. */
async function makeHome(ws: Workspace): Promise<string> {
  const r = await ws.exec(["mktemp", "-d", "/tmp/quine-gemini-XXXXXX"], { timeoutMs: 30_000 });
  const dir = r.stdout.trim();
  if (r.code !== 0 || !/^\/tmp\/quine-gemini-[A-Za-z0-9]{6}$/.test(dir)) {
    throw new Error(`Home konnte nicht angelegt werden: ${r.stderr.trim().slice(0, 200) || `Code ${r.code}`}`);
  }
  return dir;
}

/** Schreibt eine Datei (Modus 600) über stdin, nie über die Befehlszeile (die auf dem Host in der Prozessliste stünde). */
async function writeFile(ws: Workspace, path: string, content: string): Promise<void> {
  const writer = ws.spawn(["sh", "-c", 'umask 077; mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", path], { stdin: content, timeoutMs: 30_000 });
  const { code } = await writer.wait();
  if (code !== 0) throw new Error(`Datei im Home konnte nicht geschrieben werden: ${writer.stderr().trim().slice(0, 200)}`);
}

function isJsonObject(text: string): boolean {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

/** Alle langen Zeichenketten (Tokens) aus einem JSON-Secret, die nicht in Text nach außen gelangen dürfen */
function tokensOf(secret: string): string[] {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.length >= 16) out.add(v);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (typeof v === "object" && v !== null) Object.values(v).forEach(walk);
  };
  try {
    walk(JSON.parse(secret));
  } catch {
    // kein JSON (API-Schlüssel)
  }
  return [...out].sort((x, y) => y.length - x.length);
}

/** Entfernt die Anmeldung und alles, was wie ein Token (Google-API-Schlüssel, OAuth-Token, JWT) aussieht, aus Text, der nach außen geht. */
export function scrub(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const s of secrets) {
    if (!set(s)) continue;
    out = out.split(s).join("***");
    for (const t of tokensOf(s)) out = out.split(t).join("***");
  }
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,}/g, "***");
  out = out.replace(/\b(?:ya29|1\/\/)[A-Za-z0-9._-]{16,}/g, "***");
  out = out.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?/g, "***");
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
