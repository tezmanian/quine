import type { Workspace } from "@quine/plugin-sdk";
import { runChecks, type RunChecksOptions } from "./checks.js";

/**
 * Vorbereitung der Sandbox (`sandbox.setupCommand`, z. B. `pnpm install --frozen-lockfile`): Der Befehl läuft nach dem Klonen und
 * vor dem Agent in der Sandbox, nie auf dem Host. Er bekommt wie der Prüfbefehl keine zusätzliche Umgebung (keine Zugangsdaten)
 * und nur die Netz-Grenzen der Sandbox. Die Ausführung teilt sich mit der Prüfung `runChecks`.
 */

export interface SetupRun {
  /** `skipped`: kein Befehl; `ok`: Code 0; `failed`: alles andere (auch Zeitgrenze, nicht ausführbar) */
  status: "skipped" | "ok" | "failed";
  /** Eine Zeile Begründung bei `failed` (noch nicht entschärft, aber von Secrets bereinigt) */
  reason: string;
  /** Die Ausgabe sieht nach nicht erreichbarer Registry aus */
  registryUnreachable: boolean;
  /** Der Lauf wurde von außen beendet (Abbruch, Limit, Beenden des Workers) */
  aborted: boolean;
  durationMs: number;
}

const SKIPPED: SetupRun = { status: "skipped", reason: "", registryUnreachable: false, aborted: false, durationMs: 0 };

export async function runSetup(
  ws: Pick<Workspace, "spawn">,
  command: string,
  timeoutMs: number,
  onLine: (line: string) => void,
  options: RunChecksOptions = {},
): Promise<SetupRun> {
  if (command.trim() === "") return SKIPPED;
  const scrub = options.scrub ?? ((t: string) => t);
  const started = Date.now();
  try {
    const r = await runChecks(ws, command, timeoutMs, onLine, options);
    const minutes = Math.max(1, Math.round(timeoutMs / 60_000));
    const reason = r.ok ? "" : r.aborted ? "abgebrochen" : r.timedOut ? `Zeitgrenze von ${minutes} min erreicht (Einstellung sandbox.setupTimeoutMinutes)` : `Code ${r.code}`;
    return { status: r.ok ? "ok" : "failed", reason, registryUnreachable: r.registryUnreachable, aborted: r.aborted, durationMs: r.durationMs };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { status: "failed", reason: `nicht ausführbar: ${scrub(text.split("\n")[0] ?? "").slice(0, 200)}`, registryUnreachable: false, aborted: false, durationMs: Date.now() - started };
  }
}
