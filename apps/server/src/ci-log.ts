import { neutralize } from "./ticket-comment.js";

/**
 * Log-Auszüge für die CI-Reparatur (Entscheidung 0022, Punkt 2). Reine Funktionen.
 * Das Log ist fremder Text (Tests, Abhängigkeiten und Ticketinhalt können es beeinflussen): Der Auszug wird entschärft,
 * begrenzt und von Farbsequenzen und Zeilen mit Zugangsdaten befreit.
 */

/** Höchstlänge des Auszugs je fehlgeschlagenem Lauf (Zeichen). */
export const MAX_EXCERPT = 20_000;
/** Höchstzahl der Läufe, deren Auszug in den Job kommt. */
export const MAX_FAILURES = 3;
/** Zeilen vor und ab der ersten Fehlerzeile. */
export const LINES_BEFORE = 40;
export const LINES_AFTER = 160;

const ZWSP = "\u200B";
const ERROR_LINE = /FAIL|Error|error TS|✘|##\[error\]/;
/** Zeilen mit Token-Muster (GitHub-Tokens, Authorization-Header, Git-Zugangsdaten) werden nie ausgegeben. */
const SECRET_LINE = /\bgh[pousr]_[A-Za-z0-9_]{16,}|\bgithub_pat_[A-Za-z0-9_]{16,}|authorization\s*[:=]|\bbearer\s+[A-Za-z0-9._~+/=-]{16,}|x-access-token/i;
export const REMOVED_LINE = "[Zeile mit Zugangsdaten entfernt]";

/** Entfernt ANSI-Escape-Sequenzen (Farben, Cursor, OSC). */
export function stripAnsi(text: string): string {
  return text
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-Z\\-_]/g, "");
}

/** Wie `neutralize`, aber ohne Ausnahme für Code: Im Prompt gibt es keinen Grund, `@` oder `<!--` unverändert zu lassen. */
export function neutralizeLog(text: string): string {
  const out = text
    .split("\n")
    .map((line) => neutralize(line))
    .join("\n")
    .replaceAll("<!--", "&lt;!--")
    .replaceAll("-->", "--&gt;")
    .replace(/@(?!\u200B)/g, `@${ZWSP}`);
  return out;
}

function cutEnd(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max);
  if (/[\ud800-\udbff]$/.test(cut)) cut = cut.slice(0, -1);
  return cut;
}

function cutStart(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(text.length - max);
  if (/^[\udc00-\udfff]/.test(cut)) cut = cut.slice(1);
  return cut;
}

/**
 * Auszug aus einem Log: bevorzugt der Bereich um die erste Zeile mit `FAIL`, `Error`, `error TS`, `✘` oder `##[error]`
 * (40 Zeilen davor, 160 danach), sonst das Ende. Höchstens `MAX_EXCERPT` Zeichen, entschärft, ohne Zeilen mit Zugangsdaten.
 */
export function excerpt(log: string, max: number = MAX_EXCERPT): string {
  const lines = stripAnsi(log)
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (SECRET_LINE.test(line) ? REMOVED_LINE : line));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const first = lines.findIndex((line) => ERROR_LINE.test(line));
  if (first >= 0) {
    const window = lines.slice(Math.max(0, first - LINES_BEFORE), first + LINES_AFTER + 1).join("\n");
    return cutEnd(neutralizeLog(window), max);
  }
  // Kein Fehlermuster: das Ende, höchstens 200 Zeilen (und dann höchstens `max` Zeichen).
  return cutStart(neutralizeLog(lines.slice(-(LINES_BEFORE + LINES_AFTER)).join("\n")), max);
}

export interface FailureInput {
  name: string;
  url?: string | undefined;
  log: string;
}

/** Ein fehlgeschlagener Lauf samt Auszug, wie er im Job-Payload (`fix.failures`) steht. */
export interface Failure {
  name: string;
  url?: string;
  log: string;
}

const oneLine = (text: string, max: number): string => cutEnd(neutralizeLog(stripAnsi(text)).replace(/\s+/g, " ").trim(), max);

/** Höchstens `MAX_FAILURES` Läufe, je mit entschärftem Namen, https-Adresse und Auszug. */
export function buildFailures(inputs: readonly FailureInput[]): Failure[] {
  return inputs.slice(0, MAX_FAILURES).map((input) => {
    const failure: Failure = { name: oneLine(input.name, 200) || "(ohne Namen)", log: excerpt(input.log) };
    if (input.url !== undefined) {
      try {
        const url = new URL(input.url);
        if (url.protocol === "https:" && input.url.length <= 500) failure.url = url.toString();
      } catch {
        // keine gültige Adresse: weglassen
      }
    }
    return failure;
  });
}
