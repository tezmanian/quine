import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ROLES as ALL_ROLES, type Role } from "./roles.js";
import { readEnvFile } from "./dotenv.js";
import { parseLogLevel, type LogLevel } from "./log.js";
import type { SmtpConfig } from "./notification-senders.js";

export type Env = Readonly<Record<string, string | undefined>>;

export interface ServerConfig {
  /** Absoluter Datenordner (`QUINE_DATA_DIR`, Standard `./data`) */
  dataDir: string;
  /** Datenbankdatei, Standard `<dataDir>/quine.db` */
  dbPath: string;
  /** Plugin-Konfiguration ohne Secrets, `<dataDir>/plugins.json` */
  pluginsFile: string;
  /** Ordner mit den Plugins (`QUINE_PLUGINS_DIR`, Standard: `plugins/` des Repos) */
  pluginsDir: string;
  /** Name des Storage-Plugins */
  storagePlugin: string;
  host: string;
  port: number;
  /** Bearer-Token der Worker-API; ohne Token startet die Worker-API nicht. */
  workerToken: string | undefined;
  /**
   * Bearer-Token für `/api` und `/events` (`QUINE_UI_TOKEN`). Pflicht, wenn `host` nicht
   * nur lokal erreichbar ist; sonst optional.
   */
  uiToken: string | undefined;
  /** Höchstzahl Vergaben je Job (Entscheidung 0004, Punkt 4) */
  maxAttempts: number;
  /** Dauer der Job-Sperre je Vergabe */
  lockMs: number;
  /** Wartezeit bis zur Wiederholung nach einem fehlgeschlagenen Versuch */
  retryDelayMs: number;
  /** Wartezeit, wenn ein fortzusetzender Lauf wegen voller Projektauslastung noch nicht starten kann */
  resumeDelayMs: number;
  /** Wartezeit nach `limitHit` ohne (gültiges) `resetsAt` */
  limitFallbackMs: number;
  /** Abstand der Abfragen offener Pull Requests (`QUINE_PR_POLL_MS`, Standard 60 s); 0 schaltet die Abfrage ab */
  prPollMs: number;
  /** Abstand der Abfragen der Ticketsysteme (`QUINE_INTAKE_POLL_MS`, Standard 120 s); 0 schaltet die Ticket-Annahme ab */
  intakePollMs: number;
  /** Öffentliche Adresse der Web-UI für Links in Tickets (`QUINE_WEB_PUBLIC_URL`, Standard http://localhost:3000, ohne Schrägstrich am Ende) */
  webPublicUrl: string;
  /** Erlaubte Ursprünge (`Origin`) für den WebSocket `/events` (`QUINE_WEB_ORIGIN`, kommagetrennt) */
  webOrigins: string[];
  /** Höchstgröße des Verlaufs der Lauf-Ereignisse je Lauf in Bytes (`QUINE_RUN_LOG_MAX_BYTES`, Standard 5 MB) */
  runLogMaxBytes: number;
  /** Höchstgröße eines Patches gescheiterter Läufe in Bytes (`QUINE_PATCH_MAX_BYTES`, Standard 20 MiB; Worker und Server gleich setzen) */
  patchMaxBytes: number;
  /** Höchstgröße der Artefakte je Lauf in Bytes, entpackt (`QUINE_ARTIFACT_MAX_BYTES`, Standard 50 MiB; Worker und Server gleich setzen) */
  artifactMaxBytes: number;
  /** Login-Name des ersten Admins (`QUINE_BOOTSTRAP_ADMIN`, Entscheidung 0017); nur wirksam, solange es noch keinen Benutzer gibt */
  bootstrapAdmin: string | undefined;
  /** Rolle neuer Benutzer (`QUINE_DEFAULT_ROLE`: admin | maintainer | member | viewer, Standard viewer) */
  defaultRole: Role;
  /** `QUINE_TRUST_PROXY=1`: `X-Forwarded-For` gilt als Quelle eines Anmeldeversuchs (nur hinter einem vertrauenswürdigen Reverse-Proxy); Standard aus */
  trustProxy: boolean;
  /** Logstufe des Servers und der Plugins (`QUINE_LOG_LEVEL`: debug | info | warn | error, Standard info); `debug` zeigt u. a. die Octokit-Zeilen */
  logLevel: LogLevel;
  /** Grundwartezeit je Fehlversuch bei der Anmeldung in ms (wächst mit jedem Fehlversuch, höchstens 5 s); nur für Tests änderbar */
  authFailDelayMs: number;
  /**
   * Eigener Port nur für `/mcp` (`QUINE_MCP_PORT`, Entscheidung 0032); ohne Wert gibt es keinen MCP-Zugang. Der Tunnel zeigt auf diesen
   * Port, nicht auf `port`: So bleiben `/api`, `/worker` und `/events` auch bei falsch eingerichtetem Tunnel intern.
   */
  /** SMTP für E-Mail-Benachrichtigungen (`QUINE_SMTP_HOST`, `_PORT`, `_USER`, `_PASSWORD`, `_FROM`, `_SECURE`); ohne Host und Absender ist E-Mail aus */
  smtp: SmtpConfig | undefined;
  mcpPort: number | undefined;
  /** Adresse des MCP-Ports (`QUINE_MCP_HOST`, Standard wie `host`) */
  mcpHost: string;
  /** Aufrufe je Token und Fenster an `/mcp` (Standard 60); nur für Tests änderbar */
  mcpRateLimit: number;
  /** Fenster der Ratenbegrenzung in ms (Standard 60 s); nur für Tests änderbar */
  mcpRateWindowMs: number;
  /**
   * Eigener Port nur für den Teams-Eingang (`QUINE_CHAT_INBOUND_PORT`, Entscheidung 0042); ohne Wert gibt es keinen. Er bedient nur
   * `POST /api/chat/teams/messages`; ein Tunnel oder Proxy zeigt darauf, damit nicht die ganze API nach außen geht.
   */
  chatInboundPort: number | undefined;
  /** Adresse dieses Ports (`QUINE_CHAT_INBOUND_HOST`, Standard wie `host`) */
  chatInboundHost: string;
  /** Aufrufe je Client-Adresse und Fenster am Teams-Eingang (Standard 300); nur für Tests änderbar */
  chatInboundRateLimit: number;
  /** Fenster der Ratenbegrenzung in ms (Standard 60 s); nur für Tests änderbar */
  chatInboundRateWindowMs: number;
  /** Quine-Repo für den Hinweis auf neue Version (`QUINE_REPO_URL`); ohne Wert gibt es keinen Hinweis */
  quineRepoUrl: string | undefined;
  /** SCM-Plugin dafür (`QUINE_REPO_SCM`, Standard github = @quine/plugin-scm-github) */
  quineRepoScm: string;
}

export interface LoadedConfig {
  config: ServerConfig;
  /**
   * Prozess-Umgebung plus `<dataDir>/.env` (echte Umgebungsvariablen haben Vorrang).
   * Nur für Secrets und Einstellungen gedacht, nie ausgeben oder loggen.
   */
  env: Env;
}

export const DEFAULT_STORAGE_PLUGIN = "@quine/plugin-storage-sqlite";

/** Standard-Datenordner: `data/` im Hauptverzeichnis des Repos, nicht im Arbeitsverzeichnis des Prozesses (Runde 9). */
export function defaultDataDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "data");
}

/** `plugins/` des Repos, von `apps/server/{src,dist}` aus gesehen. */
function defaultPluginsDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "plugins");
}

const DEFAULT_WEB_ORIGINS = ["http://localhost:3000", "http://127.0.0.1:3000"];

/** `QUINE_WEB_ORIGIN`: kommagetrennte Ursprünge (Schema, Host, Port; ohne Pfad), Standard die lokale Web-UI auf Port 3000. */
function originsFrom(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return DEFAULT_WEB_ORIGINS;
  return raw
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "")
    .map((o) => {
      let url: URL;
      try {
        url = new URL(o);
      } catch {
        throw new Error(`QUINE_WEB_ORIGIN: "${o}" ist keine gültige Adresse (erwartet z. B. https://quine.example.org)`);
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("QUINE_WEB_ORIGIN muss mit http:// oder https:// beginnen");
      return url.origin;
    });
}

/** `QUINE_WEB_PUBLIC_URL`: http(s)-Adresse der Web-UI; ein Schrägstrich am Ende wird entfernt. */
function publicUrlFrom(raw: string | undefined): string {
  if (raw === undefined || raw.trim() === "") return "http://localhost:3000";
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`QUINE_WEB_PUBLIC_URL: "${raw}" ist keine gültige Adresse (erwartet z. B. https://quine.example.org)`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("QUINE_WEB_PUBLIC_URL muss mit http:// oder https:// beginnen");
  if (url.username !== "" || url.password !== "") throw new Error("QUINE_WEB_PUBLIC_URL darf keine Zugangsdaten enthalten");
  return raw.trim().replace(/\/+$/, "");
}

/** SMTP aus der Umgebung; `QUINE_SMTP_SECURE`: starttls (Standard), tls oder none. Ohne Host oder Absender: undefined (E-Mail aus). */
function smtpFrom(env: Env): SmtpConfig | undefined {
  const host = env["QUINE_SMTP_HOST"]?.trim();
  const from = env["QUINE_SMTP_FROM"]?.trim();
  if (!host || !from) return undefined;
  const secure = (env["QUINE_SMTP_SECURE"]?.trim().toLowerCase() || "starttls") as string;
  if (secure !== "starttls" && secure !== "tls" && secure !== "none") throw new Error("QUINE_SMTP_SECURE: erlaubt sind starttls, tls und none");
  const user = env["QUINE_SMTP_USER"]?.trim();
  const password = env["QUINE_SMTP_PASSWORD"];
  return { host, port: intFrom(env, "QUINE_SMTP_PORT", secure === "tls" ? 465 : 587, 1), from, secure, ...(user ? { user } : {}), ...(password ? { password } : {}) };
}

/** `QUINE_REPO_SCM`: Kurzname (`github`) oder voller Plugin-Name; Standard `@quine/plugin-scm-github`. */
function scmNameFrom(raw: string | undefined): string {
  const name = raw?.trim() || "github";
  return name.includes("/") ? name : `@quine/plugin-scm-${name}`;
}

/** `QUINE_DEFAULT_ROLE`: admin, maintainer, member oder viewer (Standard viewer); alles andere ist ein Startfehler. */
function roleFrom(raw: string | undefined): Role {
  if (raw === undefined || raw.trim() === "") return "viewer";
  const role = raw.trim().toLowerCase();
  if (!(ALL_ROLES as readonly string[]).includes(role)) {
    throw new Error(`QUINE_DEFAULT_ROLE: "${raw}" ist keine Rolle (erlaubt: admin, maintainer, member, viewer)`);
  }
  return role as Role;
}

function intFrom(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} muss eine ganze Zahl >= ${min} sein`);
  }
  return value;
}

/** Port ohne Standard: nicht gesetzt = aus; sonst 1 bis 65535. */
function optionalPort(env: Env, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error(`${name} muss eine ganze Zahl von 1 bis 65535 sein`);
  return value;
}

/**
 * Löst die Konfiguration auf: legt den Datenordner an und lädt dort die
 * optionale `.env`. `overrides` ist für Tests (z. B. `dbPath: ":memory:"`).
 */
export function loadConfig(processEnv: Env = process.env, overrides: Partial<ServerConfig> = {}): LoadedConfig {
  const explicitDir = processEnv["QUINE_DATA_DIR"];
  const dataDir = resolve(overrides.dataDir ?? (explicitDir !== undefined && explicitDir.trim() !== "" ? explicitDir : defaultDataDir()));
  mkdirSync(dataDir, { recursive: true });

  // Leere Umgebungsvariablen zählen als nicht gesetzt; sonst könnte die .env nie etwas liefern.
  const env: Env = { ...readEnvFile(join(dataDir, ".env")), ...nonEmptyOnly(processEnv) };
  const token = env["QUINE_WORKER_TOKEN"];

  const config: ServerConfig = {
    dataDir,
    dbPath: join(dataDir, "quine.db"),
    pluginsFile: join(dataDir, "plugins.json"),
    pluginsDir: resolve(env["QUINE_PLUGINS_DIR"] ?? defaultPluginsDir()),
    storagePlugin: env["QUINE_STORAGE_PLUGIN"] ?? DEFAULT_STORAGE_PLUGIN,
    host: env["QUINE_HOST"] ?? "127.0.0.1",
    port: intFrom(env, "QUINE_PORT", 3001, 0),
    workerToken: token === undefined || token === "" ? undefined : token,
    uiToken: env["QUINE_UI_TOKEN"] === "" ? undefined : env["QUINE_UI_TOKEN"],
    maxAttempts: intFrom(env, "QUINE_MAX_ATTEMPTS", 3, 1),
    lockMs: intFrom(env, "QUINE_LOCK_MS", 5 * 60_000, 1),
    retryDelayMs: intFrom(env, "QUINE_RETRY_DELAY_MS", 30_000, 0),
    resumeDelayMs: intFrom(env, "QUINE_RESUME_DELAY_MS", 30_000, 1),
    limitFallbackMs: intFrom(env, "QUINE_LIMIT_FALLBACK_MS", 15 * 60_000, 1),
    prPollMs: intFrom(env, "QUINE_PR_POLL_MS", 60_000, 0),
    intakePollMs: intFrom(env, "QUINE_INTAKE_POLL_MS", 120_000, 0),
    webPublicUrl: publicUrlFrom(env["QUINE_WEB_PUBLIC_URL"]),
    webOrigins: originsFrom(env["QUINE_WEB_ORIGIN"]),
    runLogMaxBytes: intFrom(env, "QUINE_RUN_LOG_MAX_BYTES", 5 * 1024 * 1024, 1024),
    patchMaxBytes: intFrom(env, "QUINE_PATCH_MAX_BYTES", 20 * 1024 * 1024, 1),
    artifactMaxBytes: intFrom(env, "QUINE_ARTIFACT_MAX_BYTES", 50 * 1024 * 1024, 1),
    bootstrapAdmin: env["QUINE_BOOTSTRAP_ADMIN"]?.trim() || undefined,
    defaultRole: roleFrom(env["QUINE_DEFAULT_ROLE"]),
    trustProxy: env["QUINE_TRUST_PROXY"]?.trim() === "1",
    logLevel: parseLogLevel(env["QUINE_LOG_LEVEL"]),
    authFailDelayMs: 400,
    smtp: smtpFrom(env),
    mcpPort: optionalPort(env, "QUINE_MCP_PORT"),
    mcpHost: env["QUINE_MCP_HOST"]?.trim() || env["QUINE_HOST"] || "127.0.0.1",
    mcpRateLimit: 60,
    mcpRateWindowMs: 60_000,
    chatInboundPort: optionalPort(env, "QUINE_CHAT_INBOUND_PORT"),
    chatInboundHost: env["QUINE_CHAT_INBOUND_HOST"]?.trim() || env["QUINE_HOST"] || "127.0.0.1",
    chatInboundRateLimit: 300,
    chatInboundRateWindowMs: 60_000,
    quineRepoUrl: env["QUINE_REPO_URL"]?.trim() || undefined,
    quineRepoScm: scmNameFrom(env["QUINE_REPO_SCM"]),
    ...definedOnly(overrides),
  };
  if (!isLoopbackHost(config.host) && config.uiToken === undefined) {
    throw new Error(`QUINE_HOST=${config.host} ist von außen erreichbar: Der Start verlangt dafür QUINE_UI_TOKEN (Bearer-Token für /api und /events)`);
  }
  return { config, env };
}

/** Adressen, auf denen der Server nur vom eigenen Rechner aus erreichbar ist. */
export function isLoopbackHost(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function nonEmptyOnly(env: Env): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined && value !== "") result[key] = value;
  return result;
}

function definedOnly<T extends object>(env: T): Partial<T> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) result[key] = value;
  return result as Partial<T>;
}
