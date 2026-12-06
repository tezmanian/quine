import type { Logger } from "@quine/plugin-sdk";

/** Konsole mit Präfix. Daten werden nur als Objekt angehängt; Secrets gehören nie hierher. */
export function consoleLogger(prefix: string): Logger {
  const tag = `[${prefix}]`;
  const line =
    (fn: (...args: unknown[]) => void) =>
    (msg: string, data?: unknown): void => {
      if (data === undefined) fn(tag, msg);
      else fn(tag, msg, data);
    };
  return { debug: line(console.debug), info: line(console.info), warn: line(console.warn), error: line(console.error) };
}

export const silentLogger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
