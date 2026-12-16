import type { Workspace } from "@quine/plugin-sdk";
import { looksLikeRegistryFailure } from "./checks.js";

/**
 * Schritt einer Automatisierung (Entscheidung 0047, Baustein A): Der Befehl des Projekts läuft in der Sandbox auf dem Stand von `main`,
 * ohne zusätzliche Umgebung (keine Zugangsdaten), mit Zeitlimit und Größenlimit der Ausgabe. Der Worker wertet nichts aus und schreibt
 * nie in die Datenbank oder ins Repo: Er meldet rohe Ausgabe, Exit-Code, Dauer und Hinweise (`timeout`, `network`) über die API; der
 * Server wertet sie aus. Zeitlimit und nicht erreichbares Netz sind Hinweise, nie „keine Befunde“.
 */

/** Höchstens so viele Zeichen der Ausgabe gehen an den Server (dort gilt dieselbe Grenze) */
export const MAX_AUTOMATION_OUTPUT_CHARS = 200_000;
/** Zeit über die Grenze der Sandbox hinaus, bevor der Worker selbst beendet */
const KILL_GRACE_MS = 10_000;
/** Höchstens so viele Zeilen gehen live ins Log */
const MAX_LIVE_LINES = 50;
const MAX_LINE_CHARS = 300;

/** Allgemeine Netzfehler beliebiger Werkzeuge und Hosts (npm, Packagist, osv, …), nicht nur `registry.`-Hosts */
const NETWORK_PATTERNS = [
  /\b(?:ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT)\b/,
  /could not resolve host/i,
  /could not resolve hostname/i,
  /temporary failure in name resolution/i,
  /name or service not known/i,
  /network is unreachable/i,
  /no route to host/i,
  /connection refused/i,
  /failed to connect to/i,
  /curl error 6\b/i,
  /dial tcp[^\n]*(?:lookup|connection refused|i\/o timeout|unreachable)/i,
  /no such host/i,
];

export const looksLikeNetworkFailure = (text: string): boolean => looksLikeRegistryFailure(text) || NETWORK_PATTERNS.some((re) => re.test(text));

export type AutomationHint ="timeout" | "network";

/** Das Ergebnis, wie es an den Server geht (Feld `automation` von `complete`) */
export interface AutomationRaw {
  output: string;
  exitCode: number | null;
  durationMs: number;
  hints: AutomationHint[];
  /** Die Ausgabe wurde am Größenlimit abgeschnitten */
  truncated: boolean;
}

export interface RunAutomationOptions {
  /** Entfernt Secrets aus der Ausgabe, bevor sie den Worker verlässt */
  scrub?: (text: string) => string;
  /** Beendet den Prozess (Abbruch des Laufs) */
  signal?: AbortSignal;
  /** Eine Zeile fürs Live-Log (gekürzt, höchstens `MAX_LIVE_LINES`) */
  onLine?: (line: string) => void;
}

/**
 * Führt `command` in der Sandbox aus. Ausgabe ist der Anfang von stdout (ein JSON-Bericht braucht seinen Anfang); ist stdout leer, ist es
 * das Ende von stderr (damit eine Fehlermeldung nicht verloren geht). Wird der Lauf von außen beendet, ist `aborted` wahr und es gibt
 * kein Ergebnis zu melden.
 */
function isValidJson(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  try {
    JSON.parse(t);
    return true;
  } catch {
    return false;
  }
}

export async function runAutomationCommand(ws: Pick<Workspace, "spawn">, command: string, timeoutMs: number, options: RunAutomationOptions = {}): Promise<AutomationRaw & { aborted: boolean }> {
  const scrub = options.scrub ?? ((t: string) => t);
  const started = Date.now();
  const proc = ws.spawn(["bash", "-c", command], { timeoutMs });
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
  let size = 0;
  let truncated = false;
  let live = 0;
  try {
    for await (const raw of proc.lines) {
      const line = scrub(raw);
      if (size + line.length + 1 > MAX_AUTOMATION_OUTPUT_CHARS) {
        truncated = true;
        const room = MAX_AUTOMATION_OUTPUT_CHARS - size - 1;
        if (room > 0) parts.push(line.slice(0, room));
        size = MAX_AUTOMATION_OUTPUT_CHARS;
        continue; // den Rest nur lesen, damit der Prozess nicht an einer vollen Pipe hängt
      }
      parts.push(line);
      size += line.length + 1;
      if (live < MAX_LIVE_LINES) {
        live += 1;
        options.onLine?.(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line);
      }
    }
    const { code } = await proc.wait();
    const stderr = scrub(proc.stderr());
    let output = parts.join("\n");
    if (output.trim() === "" && stderr.trim() !== "") output = stderr.slice(-MAX_AUTOMATION_OUTPUT_CHARS);
    if (code === 124) timedOut = true;
    const hints: AutomationHint[] = [];
    if (timedOut) hints.push("timeout");
    // Ein nicht erreichbares Netz oder eine nicht erreichbare Datenbank des Werkzeugs: nie „keine Befunde“.
    // Audit-Werkzeuge enden bei Befunden mit Exit-Code ≠ 0 und ihre Berichtstexte sind Fremdtext, kein Netzsignal:
    // geprüft wird nur stderr und stdout nur, wenn es kein gültiger JSON-Bericht ist.
    const stdout = parts.join("\n");
    if (code !== 0 && (looksLikeNetworkFailure(stderr) || (!isValidJson(stdout) && looksLikeNetworkFailure(stdout)))) hints.push("network");
    return { output, exitCode: timedOut || aborted ? null : code, durationMs: Date.now() - started, hints, truncated, aborted };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (timedOut || aborted) kill();
  }
}
