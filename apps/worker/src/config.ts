import { WORKER_ID_PATTERN } from "./settings.js";
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "./env.js";
import { DEFAULT_MIN_FREE_PERCENT } from "./disk.js";
import { DEFAULT_ORPHAN_SWEEP_MS } from "./janitor.js";

export type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_AGENT_PLUGIN = "@quine/plugin-agent-claude-code";
export const DEFAULT_SANDBOX_PLUGIN = "@quine/plugin-sandbox-docker";
export const DEFAULT_SCM_PLUGIN = "@quine/plugin-scm-github";

export interface WorkerConfig {
  /** Basis-URL des Servers, z. B. `http://127.0.0.1:3001` (`QUINE_SERVER_URL`) */
  serverUrl: string;
  /** Bearer-Token der Worker-API (`QUINE_WORKER_TOKEN`) */
  workerToken: string;
  /** Datenordner des Workers (`QUINE_DATA_DIR`, Standard `./data`): `.env`, `worker-plugins.json`, Sandboxes */
  dataDir: string;
  /** `<dataDir>/worker-plugins.json`: Konfiguration der Agent- und Sandbox-Plugins (ohne Secrets) */
  pluginsFile: string;
  /**
   * Arbeitsordner der Sandbox-Klone (`QUINE_WORK_DIR`), Standard `<dataDir>/sandboxes`. Im Container muss er unter demselben
   * Pfad liegen wie auf dem Host (Entscheidung 0017); der Worker prüft das beim Start.
   */
  sandboxWorkDir: string;
  /** Ordner für das Test-Repo der Prüfung beim Start, Standard `<dataDir>/probe` */
  probeDir: string;
  pluginsDir: string;
  agentPlugin: string;
  sandboxPlugin: string;
  /** SCM-Plugin für Klon-URL und Zugangsdaten des Pushs (`QUINE_SCM_PLUGIN`); muss das des Projekts sein */
  scmPlugin: string;
  /** Autor und Committer der Commits des Workers (`QUINE_GIT_AUTHOR_NAME`/`QUINE_GIT_AUTHOR_EMAIL`) */
  gitAuthorName: string;
  gitAuthorEmail: string;
  /** Wie viele Jobs gleichzeitig laufen, ohne UI-Wert (`QUINE_WORKER_CONCURRENCY`, Standard 1); die Web-UI hat Vorrang (Entscheidung 0019 B) */
  concurrency: number;
  /** Stabile Kennung dieses Workers (`QUINE_WORKER_ID`); der Server speichert Werte je Kennung (z. B. Kapazität). Ohne Angabe: zufällig je Prozessstart */
  workerId?: string;
  /** Wartezeit zwischen zwei Abfragen, wenn es nichts zu tun gibt */
  pollMs: number;
  /** Obergrenze der Wartezeit nach Fehlern beim Abfragen */
  pollMaxMs: number;
  /** Wiederholungen beim Senden von Ereignissen, wenn der Server nicht erreichbar ist */
  eventRetries: number;
  eventRetryDelayMs: number;
  requestTimeoutMs: number;
  /** Zusätzliche Hosts für die Netzfreigabe der Sandbox (Paket-Registries …); vom Betreiber, nie aus Aufgaben */
  extraNetworkAllow: string[];
  model: string | undefined;
  effort: "low" | "medium" | "high" | undefined;
  /** Beim Start verwaiste Sandboxes entfernen (Standard an; nur ein Worker je Docker-Rechner) */
  cleanupOrphans: boolean;
  /** Beim Start mit einer kurzlebigen Sandbox `claude --version` gegen `imageVersion` prüfen */
  checkImageVersion: boolean;
  /** Abstand der Herzschläge in langen stillen Phasen; Standard: 40 % der Sperrdauer des Jobs */
  heartbeatMs: number | undefined;
  /** Abstand des Aufräumens verwaister Sandboxes in ms (`QUINE_ORPHAN_SWEEP_MS`, Standard 60 min, 0 = aus) */
  orphanSweepMs: number;
  /** Unter so viel Prozent freiem Platz (Docker-Datenordner, `data/`) holt der Worker keine Jobs (`QUINE_MIN_FREE_PERCENT`, Standard 10, 0 = aus) */
  minFreePercent: number;
  /** Höchstgröße eines Patches gescheiterter Läufe in Bytes (`QUINE_PATCH_MAX_BYTES`, Standard 20 MiB; wie beim Server) */
  patchMaxBytes: number;
  /** Höchstgröße der Artefakte je Lauf in Bytes, entpackt (`QUINE_ARTIFACT_MAX_BYTES`, Standard 50 MiB; wie beim Server) */
  artifactMaxBytes: number;
}

export interface LoadedConfig {
  config: WorkerConfig;
  /** Prozess-Umgebung plus `<dataDir>/.env` (echte Variablen haben Vorrang); nur für Secrets, nie ausgeben */
  env: Env;
}

function intFrom(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} muss eine ganze Zahl >= ${min} sein`);
  return value;
}

function boolFrom(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (["1", "true", "ja", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "nein", "no", "off"].includes(raw)) return false;
  throw new Error(`${name} muss 0 oder 1 sein`);
}

/** Standard-Datenordner: `data/` im Hauptverzeichnis des Repos, nicht im Arbeitsverzeichnis des Prozesses (Runde 9). */
export function defaultDataDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data");
}

/** `plugins/` des Repos, von `apps/worker/{src,dist}` aus gesehen. */
function defaultPluginsDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins");
}

/**
 * Löst die Konfiguration auf: Datenordner anlegen, dort die optionale `.env` laden (Secrets wie
 * `CLAUDE_CODE_OAUTH_TOKEN`), Einstellungen aus der Umgebung lesen. Fehlen `QUINE_SERVER_URL` oder
 * `QUINE_WORKER_TOKEN`, scheitert der Start mit einer Meldung, die sagt, was zu setzen ist.
 */
export function loadWorkerConfig(processEnv: Env = process.env, overrides: Partial<WorkerConfig> = {}): LoadedConfig {
  const explicitDir = processEnv["QUINE_DATA_DIR"];
  const dataDir = resolve(overrides.dataDir ?? (explicitDir !== undefined && explicitDir.trim() !== "" ? explicitDir : defaultDataDir()));
  mkdirSync(dataDir, { recursive: true });
  const merged: Record<string, string> = { ...readEnvFile(join(dataDir, ".env")) };
  for (const [key, value] of Object.entries(processEnv)) if (value !== undefined && value !== "") merged[key] = value;
  const env: Env = merged;

  const serverUrl = overrides.serverUrl ?? env["QUINE_SERVER_URL"];
  if (serverUrl === undefined) throw new Error("QUINE_SERVER_URL fehlt (z. B. http://127.0.0.1:3001)");
  let parsed: URL;
  try {
    parsed = new URL(serverUrl);
  } catch {
    throw new Error("QUINE_SERVER_URL ist keine gültige URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("QUINE_SERVER_URL muss mit http:// oder https:// beginnen");
  const workerToken = overrides.workerToken ?? env["QUINE_WORKER_TOKEN"];
  if (workerToken === undefined || workerToken === "") throw new Error("QUINE_WORKER_TOKEN fehlt (dasselbe Token wie beim Server)");

  // Leere Werte (z. B. `QUINE_EFFORT=` aus docker-compose) gelten als nicht gesetzt
  const effort = (env["QUINE_EFFORT"] ?? "").trim() === "" ? undefined : (env["QUINE_EFFORT"] as string).trim();
  if (effort !== undefined && !["low", "medium", "high"].includes(effort)) throw new Error("QUINE_EFFORT muss low, medium oder high sein");

  const workerId = (env["QUINE_WORKER_ID"] ?? "").trim();
  if (workerId !== "" && !WORKER_ID_PATTERN.test(workerId)) throw new Error("QUINE_WORKER_ID muss 1 bis 100 Zeichen lang sein und darf nur A-Z, a-z, 0-9, _ und - enthalten");

  const config: WorkerConfig = {
    serverUrl: serverUrl.replace(/\/+$/, ""),
    workerToken,
    dataDir,
    pluginsFile: join(dataDir, "worker-plugins.json"),
    sandboxWorkDir: (env["QUINE_WORK_DIR"] ?? "").trim() !== "" ? resolve(env["QUINE_WORK_DIR"] as string) : join(dataDir, "sandboxes"),
    probeDir: join(dataDir, "probe"),
    pluginsDir: resolve(env["QUINE_PLUGINS_DIR"] ?? defaultPluginsDir()),
    agentPlugin: env["QUINE_AGENT_PLUGIN"] ?? DEFAULT_AGENT_PLUGIN,
    sandboxPlugin: env["QUINE_SANDBOX_PLUGIN"] ?? DEFAULT_SANDBOX_PLUGIN,
    scmPlugin: env["QUINE_SCM_PLUGIN"] ?? DEFAULT_SCM_PLUGIN,
    gitAuthorName: env["QUINE_GIT_AUTHOR_NAME"] ?? "Quine",
    gitAuthorEmail: env["QUINE_GIT_AUTHOR_EMAIL"] ?? "quine@localhost",
    concurrency: intFrom(env, "QUINE_WORKER_CONCURRENCY", 1, 1),
    ...(workerId !== "" ? { workerId } : {}),
    pollMs: intFrom(env, "QUINE_POLL_MS", 2000, 10),
    pollMaxMs: intFrom(env, "QUINE_POLL_MAX_MS", 30_000, 10),
    eventRetries: intFrom(env, "QUINE_EVENT_RETRIES", 3, 0),
    eventRetryDelayMs: intFrom(env, "QUINE_EVENT_RETRY_DELAY_MS", 1000, 0),
    requestTimeoutMs: intFrom(env, "QUINE_REQUEST_TIMEOUT_MS", 30_000, 100),
    extraNetworkAllow: (env["QUINE_NETWORK_EXTRA"] ?? "").split(",").map((h) => h.trim()).filter(Boolean),
    model: (env["QUINE_MODEL"] ?? "").trim() === "" ? undefined : (env["QUINE_MODEL"] as string).trim(),
    effort: effort as WorkerConfig["effort"],
    cleanupOrphans: boolFrom(env, "QUINE_CLEANUP_ORPHANS", true),
    checkImageVersion: boolFrom(env, "QUINE_CHECK_IMAGE_VERSION", true),
    heartbeatMs: env["QUINE_HEARTBEAT_MS"] === undefined ? undefined : intFrom(env, "QUINE_HEARTBEAT_MS", 0, 10),
    orphanSweepMs: intFrom(env, "QUINE_ORPHAN_SWEEP_MS", DEFAULT_ORPHAN_SWEEP_MS, 0),
    minFreePercent: intFrom(env, "QUINE_MIN_FREE_PERCENT", DEFAULT_MIN_FREE_PERCENT, 0),
    patchMaxBytes: intFrom(env, "QUINE_PATCH_MAX_BYTES", 20 * 1024 * 1024, 1),
    artifactMaxBytes: intFrom(env, "QUINE_ARTIFACT_MAX_BYTES", 50 * 1024 * 1024, 1),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) (config as unknown as Record<string, unknown>)[key] = value;
  }
  return { config, env };
}
