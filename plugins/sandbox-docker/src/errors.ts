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

/** Erste Zeilen einer Fehlerausgabe, geschwärzt und gekürzt, für Fehlermeldungen. */
export function excerpt(text: string, lines = 3, maxLength = 500): string {
  const cut = redact(text.trim().split(/\r?\n/).slice(0, lines).join(" | "));
  return cut.length > maxLength ? `${cut.slice(0, maxLength - 3)}...` : cut;
}
