import type { Workspace } from "@quine/plugin-sdk";

/**
 * Prüfung vor dem Push (`checks.mode` = enforce): Der Prüfbefehl des Projekts läuft in der Sandbox, nie auf dem Host. Er bekommt
 * keine zusätzliche Umgebung (keine Zugangsdaten, auch nicht die Git-Identität des Agents) und nur die Netz-Grenzen der Sandbox.
 */

/** Höchstens so viele Zeichen vom Ende der Ausgabe werden für den Nachbesserungs-Auftrag gehalten */
export const TAIL_CHARS = 64 * 1024;
/** Höchstens so viele Zeilen gehen live ins Log (der Rest zählt nur für das Ende der Ausgabe) */
export const MAX_LIVE_LINES = 400;
export const MAX_LINE_CHARS = 300;
/** Zeit über die Grenze der Sandbox hinaus, bevor der Worker selbst beendet */
const KILL_GRACE_MS = 10_000;

export interface ChecksRun {
  ok: boolean;
  code: number;
  timedOut: boolean;
  /** Der Lauf wurde von außen beendet (Abbruch, Limit, Beenden des Workers) */
  aborted: boolean;
  durationMs: number;
  /** Ende der Ausgabe (stdout, dann stderr), höchstens ~64 KiB; noch nicht entschärft, aber von Secrets bereinigt */
  tail: string;
  /** Die Ausgabe sieht nach nicht erreichbarer Registry aus */
  registryUnreachable: boolean;
  /** Der Anfang der Ausgabe wurde abgeschnitten (mehr als `TAIL_CHARS`); `tail` ist unvollständig. Fehlt bei älteren Aufrufern. */
  truncated?: boolean;
}

const REGISTRY_PATTERNS = [
  /ENOTFOUND\s+registry\./i,
  /EAI_AGAIN\s+registry\./i,
  /(?:ECONNREFUSED|ETIMEDOUT|ECONNRESET)[^\n]*registry\./i,
  /getaddrinfo\s+(?:ENOTFOUND|EAI_AGAIN)\s+registry\./i,
  /registry\.[a-z0-9.-]+[^\n]*(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT)/i,
];

export const looksLikeRegistryFailure = (text: string): boolean => REGISTRY_PATTERNS.some((re) => re.test(text));

export interface RunChecksOptions {
  /** Entfernt Secrets aus einer Zeile, bevor sie ins Log oder in `tail` geht */
  scrub?: (text: string) => string;
  /** Beendet den Prozess (Abbruch, Limit, Beenden) */
  signal?: AbortSignal;
  /** Ordner, in dem der Befehl läuft (Mehr-Repo-Projekte, Entscheidung 0039); ohne: Standardordner der Sandbox wie bisher */
  cwd?: string;
}

/** Anzahl Zeilen vom Ende der Ausgabe, die bei roter Prüfung ins Live-Log und in den Fehlerkommentar gehen */
export const FAILURE_TAIL_LINES = 80;

/** Die letzten `max` Zeilen (ohne leere am Ende), jede auf `MAX_LINE_CHARS` gekürzt */
export function lastLines(text: string, max: number = FAILURE_TAIL_LINES): string[] {
  const trimmed = text.replace(/\s+$/, "");
  if (trimmed === "") return [];
  return trimmed
    .split("\n")
    .slice(-max)
    .map((l) => l.replace(/\r$/, ""))
    .map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS - 1)}…` : l));
}

function keepTail(parts: string[], size: { n: number; cut?: boolean }, add: string): void {
  parts.push(add);
  size.n += add.length + 1;
  while (size.n > TAIL_CHARS && parts.length > 1) {
    size.n -= (parts.shift() ?? "").length + 1;
    size.cut = true;
  }
}

export async function runChecks(
  ws: Pick<Workspace, "spawn">,
  command: string,
  timeoutMs: number,
  onLine: (line: string) => void,
  options: RunChecksOptions = {},
): Promise<ChecksRun> {
  const scrub = options.scrub ?? ((t: string) => t);
  const started = Date.now();
  const proc = ws.spawn(options.cwd === undefined ? ["bash", "-c", command] : ["bash", "-c", 'cd "$0" && exec bash -c "$1"', options.cwd, command], { timeoutMs });
  let timedOut = false;
  let aborted = false;
  const kill = (): void => void proc.kill().catch(() => undefined);
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs + KILL_GRACE_MS);
  timer.unref?.();
  const onAbort = (): void => {
    aborted = true;
    kill();
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });

  const parts: string[] = [];
  const size: { n: number; cut?: boolean } = { n: 0 };
  let live = 0;
  let hint = false;
  let registry = false;
  try {
    for await (const raw of proc.lines) {
      const line = scrub(raw);
      keepTail(parts, size, line);
      if (!registry && looksLikeRegistryFailure(line)) registry = true;
      if (live < MAX_LIVE_LINES) {
        live += 1;
        onLine(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line);
      } else if (!hint) {
        hint = true;
        onLine("(weitere Ausgabe wird nicht mehr live angezeigt; das Ende der Ausgabe geht an den Agent)");
      }
    }
    const { code } = await proc.wait();
    const stderr = scrub(proc.stderr());
    let tail = parts.join("\n");
    if (stderr.trim() !== "") {
      if (!registry && looksLikeRegistryFailure(stderr)) registry = true;
      const lines = stderr.replace(/\n+$/, "").split("\n");
      if (code !== 0) for (const l of lines.slice(-30)) onLine(l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS - 1)}…` : l);
      tail = `${tail}\n--- stderr ---\n${stderr.slice(-TAIL_CHARS)}`;
    }
    if (code === 124) timedOut = true;
    return {
      ok: code === 0 && !timedOut && !aborted,
      code,
      timedOut,
      aborted,
      durationMs: Date.now() - started,
      tail: tail.length > TAIL_CHARS ? tail.slice(-TAIL_CHARS) : tail,
      registryUnreachable: registry,
      truncated: size.cut === true || tail.length > TAIL_CHARS || stderr.length > TAIL_CHARS,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (timedOut || aborted) kill();
  }
}
