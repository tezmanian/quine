import type { Workspace } from "@quine/plugin-sdk";
import { lastLines, runChecks, type RunChecksOptions } from "./checks.js";
import type { ReviewTestMode, ReviewTestSettings } from "./settings.js";
import type { SetupState } from "./prompts.js";

/**
 * Tests im Review (`review.runTests`): Der Worker führt die Tests selbst aus, vor dem Agent, damit die Zeitgrenze deterministisch greift
 * und nicht vom Prompt abhängt. Der Befehl läuft nur in der Sandbox (nie auf dem Host), ohne Zugangsdaten und ohne Push; der Worker
 * verwirft Änderungen im Arbeitsbaum nach dem Review wie bisher. Die Ausgabe ist von Secrets bereinigt und gekürzt.
 */

/** Ordner für eigene Prüfskripte des Reviewers (außerhalb des Arbeitsbaums) */
export const REVIEW_TMP_DIR = "/tmp/quine-review";
/** Letzte Zeilen der Ausgabe, die der Reviewer sieht */
export const REVIEW_TEST_TAIL_LINES = 25;
/** Höchstlänge der Ausgabe-Zusammenfassung im Prompt */
export const REVIEW_TEST_TAIL_CHARS = 3000;
/** Höchstlänge der Kurzfassung für die behavior-Notiz */
export const REVIEW_TEST_NOTE_CHARS = 140;

export interface ReviewTestRun {
  mode: Exclude<ReviewTestMode, "off">;
  status: "ok" | "failed" | "timeout" | "skipped";
  /** Befehl, der lief (leer bei `skipped`) */
  command: string;
  /** Grund bei `failed`, `timeout`, `skipped` (eine Zeile) */
  reason: string;
  /** Letzte Zeilen der Ausgabe (von Secrets bereinigt, noch nicht als Daten entschärft) */
  tail: string;
  durationMs: number;
}

/** Gültiger Branch-Name für den pnpm-Filter (kommt vom Server, geht aber in einen Shell-Befehl) */
const SAFE_BASE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

/** Befehl je Modus; `undefined`, wenn keiner gebaut werden kann */
export function reviewTestCommand(settings: ReviewTestSettings, base: string): string | undefined {
  if (settings.mode === "custom") return settings.command.trim() === "" ? undefined : settings.command;
  if (settings.mode === "changed") return SAFE_BASE.test(base) && !base.includes("..") ? `pnpm --filter "...[origin/${base}]" test` : undefined;
  return undefined;
}

export interface RunReviewTestsOptions extends RunChecksOptions {
  /** Ergebnis der Vorbereitung der Sandbox */
  setup: SetupState;
  /** Es gibt einen `sandbox.setupCommand` */
  hasSetupCommand: boolean;
  /** Basis-Branch des Reviews */
  base: string;
}

const skipped = (mode: ReviewTestRun["mode"], reason: string): ReviewTestRun => ({ mode, status: "skipped", command: "", reason, tail: "", durationMs: 0 });

/** Tests im Review ausführen. Gibt `undefined` zurück bei `off` (nichts läuft, nichts ändert sich). */
export async function runReviewTests(
  ws: Pick<Workspace, "spawn">,
  settings: ReviewTestSettings,
  onLine: (line: string) => void,
  opts: RunReviewTestsOptions,
): Promise<ReviewTestRun | undefined> {
  if (settings.mode === "off") return undefined;
  const mode = settings.mode;
  if (!opts.hasSetupCommand) return skipped(mode, "kein sandbox.setupCommand: Abhängigkeiten sind nicht installiert");
  if (opts.setup !== "ok") return skipped(mode, typeof opts.setup === "object" ? `Vorbereitung fehlgeschlagen (${opts.setup.failed})` : "Vorbereitung nicht gelaufen");
  const command = reviewTestCommand(settings, opts.base);
  if (command === undefined) return skipped(mode, mode === "custom" ? "review.testCommand ist leer" : "Basis-Branch nicht verwendbar");
  const scrub = opts.scrub ?? ((t: string) => t);
  try {
    const r = await runChecks(ws, command, settings.timeoutMs, onLine, opts);
    const tail = lastLines(r.tail, REVIEW_TEST_TAIL_LINES).join("\n").slice(-REVIEW_TEST_TAIL_CHARS);
    const minutes = Math.max(1, Math.round(settings.timeoutMs / 60_000));
    if (r.aborted) return { mode, status: "skipped", command, reason: "abgebrochen", tail, durationMs: r.durationMs };
    if (r.ok) return { mode, status: "ok", command, reason: "", tail, durationMs: r.durationMs };
    if (r.timedOut) return { mode, status: "timeout", command, reason: `Zeitgrenze von ${minutes} min erreicht (review.testTimeoutMinutes)`, tail, durationMs: r.durationMs };
    return { mode, status: "failed", command, reason: `Code ${r.code}`, tail, durationMs: r.durationMs };
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    return { mode, status: "failed", command, reason: `nicht ausführbar: ${scrub(text.split("\n")[0] ?? "").slice(0, 200)}`, tail: "", durationMs: 0 };
  }
}

/** Kurzfassung für die behavior-Notiz und das Live-Log, z. B. „Tests (changed): ok, 42 s“ */
export function reviewTestNote(run: ReviewTestRun): string {
  const secs = `${Math.max(0, Math.round(run.durationMs / 1000))} s`;
  const head = `Tests (${run.mode}):`;
  let text: string;
  if (run.status === "ok") text = `${head} ok, ${secs}`;
  else if (run.status === "failed") text = `${head} fehlgeschlagen (${run.reason}, ${secs})`;
  else if (run.status === "timeout") text = `${head} Zeitgrenze erreicht (${run.reason.replace(/^Zeitgrenze von /, "").replace(/ erreicht.*$/, "")})`;
  else text = `${head} übersprungen (${run.reason})`;
  return text.length > REVIEW_TEST_NOTE_CHARS ? `${text.slice(0, REVIEW_TEST_NOTE_CHARS - 2)}…)` : text;
}

/** `behavior`-Notiz mit vorangestellter Kurzfassung; die Notiz des Agents wird gekürzt, damit die Kurzfassung nie abgeschnitten wird */
export function withTestNote(note: string, run: ReviewTestRun, max: number): string {
  const head = reviewTestNote(run);
  const room = max - head.length - 3;
  if (room <= 0) return head.slice(0, max);
  const trimmed = note.trim();
  return `${head} – ${trimmed.length > room ? `${trimmed.slice(0, room - 1)}…` : trimmed}`;
}
