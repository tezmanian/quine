/** Fehler des Sandbox-Plugins mit stabilem `code`. Meldungen enthalten nie Zugangsdaten aus URLs. */
export type SandboxErrorCode =
  | "invalid_input"
  | "docker_unavailable"
  | "image_failed"
  | "clone_failed"
  | "create_failed"
  | "exec_failed"
  | "destroy_failed"
  | "destroyed";

export class SandboxError extends Error {
  constructor(
    readonly code: SandboxErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "SandboxError";
  }
}

/** Ersetzt Zugangsdaten in URLs (`https://token@host`, `https://user:pass@host`) durch `***`. */
export function redact(text: string): string {
  return text.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
}

const ERROR_LINE = /ERROR|error:|failed to|not found/i;

/**
 * Auszug einer Fehlerausgabe, geschwärzt und gekürzt, für Fehlermeldungen.
 * `from: "start"` (Standard) nimmt die ersten Zeilen. `from: "end"` ist für Docker gedacht, dort steht die Ursache
 * am Ende: bevorzugt die letzten Zeilen mit `ERROR`, `error:`, `failed to`, `not found` (höchstens `lines`,
 * in Originalreihenfolge), sonst die letzten `lines` Zeilen. Leerzeilen entfallen.
 */
export function excerpt(text: string, lines = 3, maxLength = 500, options: { from?: "start" | "end" } = {}): string {
  const all = text.trim().split(/\r?\n/);
  let picked: string[];
  if (options.from === "end") {
    const filled = all.filter((l) => l.trim() !== "");
    const hits = filled.filter((l) => ERROR_LINE.test(l));
    picked = (hits.length > 0 ? hits : filled).slice(-lines);
  } else {
    picked = all.slice(0, lines);
  }
  const cut = redact(picked.join(" | "));
  return cut.length > maxLength ? `${cut.slice(0, maxLength - 3)}...` : cut;
}
