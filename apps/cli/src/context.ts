import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readEnvFile } from "@quine/worker";

export type Env = Record<string, string | undefined>;

/** Hauptverzeichnis des Repos, von `apps/cli/{src,dist}` aus gesehen. */
export function repoRoot(from: string = import.meta.url): string {
  return resolve(dirname(fileURLToPath(from)), "..", "..", "..");
}

export interface Context {
  root: string;
  /** Absoluter Datenordner (`QUINE_DATA_DIR`, Standard `<Repo>/data`) */
  dataDir: string;
  envFile: string;
  /** Prozess-Umgebung über der `.env` im Datenordner (echte Variablen haben Vorrang, leere zählen als nicht gesetzt) */
  env: Env;
  /** Nur, was in der `.env` steht */
  fileEnv: Record<string, string>;
  serverPort: number;
  webPort: number;
  serverUrl: string;
}

const nonEmpty = (v: string | undefined): v is string => v !== undefined && v.trim() !== "";

function port(value: string | undefined, fallback: number, name: string): number {
  if (!nonEmpty(value)) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${name} muss eine Portnummer zwischen 1 und 65535 sein`);
  return n;
}

/**
 * Gemeinsame Konfiguration für alle Prozesse: ein Datenordner, eine `.env`. Der Standard-Datenordner liegt im
 * Hauptverzeichnis des Repos, nicht im Arbeitsverzeichnis (Runde 9).
 */
export function loadContext(processEnv: Env = process.env, root: string = repoRoot()): Context {
  const explicit = processEnv["QUINE_DATA_DIR"];
  const dataDir = nonEmpty(explicit) ? resolve(explicit) : join(root, "data");
  const envFile = join(dataDir, ".env");
  const fileEnv = readEnvFile(envFile);
  const env: Env = { ...fileEnv };
  for (const [key, value] of Object.entries(processEnv)) if (nonEmpty(value)) env[key] = value;
  const serverPort = port(env["QUINE_PORT"], 3001, "QUINE_PORT");
  const webPort = port(env["QUINE_WEB_PORT"], 3000, "QUINE_WEB_PORT");
  const serverUrl = (nonEmpty(env["QUINE_SERVER_URL"]) ? env["QUINE_SERVER_URL"] : `http://127.0.0.1:${serverPort}`).replace(/\/+$/, "");
  return { root, dataDir, envFile, env, fileEnv, serverPort, webPort, serverUrl };
}

/** Ist ein Secret gesetzt? (Nie der Wert.) */
export const isSet = (ctx: Context, name: string): boolean => nonEmpty(ctx.env[name]);
