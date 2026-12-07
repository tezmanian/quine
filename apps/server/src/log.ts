import type { Logger } from "@quine/plugin-sdk";

export type LogLevel = "debug" | "info" | "warn" | "error";

export const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

/** `QUINE_LOG_LEVEL`: debug, info, warn oder error (Standard info, Groß-/Kleinschreibung egal); alles andere ist ein Startfehler. */
export function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined || raw.trim() === "") return "info";
  const level = raw.trim().toLowerCase();
  if (!(LOG_LEVELS as readonly string[]).includes(level)) {
    throw new Error(`QUINE_LOG_LEVEL: "${raw}" ist keine Logstufe (erlaubt: debug, info, warn, error)`);
  }
  return level as LogLevel;
}

/** Konsole mit Präfix. Zeilen unterhalb der Stufe entfallen. Daten werden nur als Objekt angehängt; Secrets gehören nie hierher. */
export function consoleLogger(prefix: string, level: LogLevel = "info"): Logger {
  const tag = `[${prefix}]`;
  const min = LOG_LEVELS.indexOf(level);
  const line =
    (own: LogLevel, fn: (...args: unknown[]) => void) =>
    (msg: string, data?: unknown): void => {
      if (LOG_LEVELS.indexOf(own) < min) return;
      if (data === undefined) fn(tag, msg);
      else fn(tag, msg, data);
    };
  // console.* wird erst beim Aufruf gelesen, damit Tests es ersetzen können.
  return {
    debug: line("debug", (...a) => console.debug(...a)),
    info: line("info", (...a) => console.info(...a)),
    warn: line("warn", (...a) => console.warn(...a)),
    error: line("error", (...a) => console.error(...a)),
  };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
