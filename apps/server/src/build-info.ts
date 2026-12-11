import { execFileSync } from "node:child_process";

/**
 * Stand des laufenden Servers und Hinweise aus PR-Texten („Hinweis auf neue Version“). Reine Funktionen, keine Datenbank.
 */

/** Gültiger Build-Commit: 7 bis 40 Hexzeichen (kleingeschrieben zurückgegeben) */
const SHA_PATTERN = /^[0-9a-f]{7,40}$/;

export type GitRunner = (args: readonly string[], cwd?: string) => string;

/** Führt `git` aus (synchron, kurze Frist); wirft bei Fehler. */
export const runGit: GitRunner = (args, cwd) => execFileSync("git", [...args], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"], windowsHide: true });

/** Normalisiert eine Commit-ID; `undefined`, wenn sie nicht 7 bis 40 Hexzeichen hat. */
export function normalizeSha(value: string | undefined): string | undefined {
  const sha = value?.trim().toLowerCase();
  return sha !== undefined && SHA_PATTERN.test(sha) ? sha : undefined;
}

/**
 * Build-Commit: `QUINE_BUILD_SHA` (gesetzt beim Image-Build), sonst `git rev-parse HEAD` im Arbeitsverzeichnis `cwd`, sonst `undefined`.
 * Ein ungültiger Wert in `QUINE_BUILD_SHA` wird verworfen (dann gilt der Rückfall auf Git).
 */
export function buildSha(env: Readonly<Record<string, string | undefined>>, execGit: GitRunner = runGit, cwd?: string): string | undefined {
  const fromEnv = normalizeSha(env["QUINE_BUILD_SHA"]);
  if (fromEnv !== undefined) return fromEnv;
  try {
    return normalizeSha(execGit(["rev-parse", "HEAD"], cwd));
  } catch {
    return undefined;
  }
}

/** Gehören zwei Commit-IDs zum selben Commit (die kürzere ist Anfang der längeren)? */
export function sameSha(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}

export type DeployNoteKind = "env" | "restart-worker" | "migration" | "other";
export interface DeployNote {
  kind: DeployNoteKind;
  /** Reiner Text, gekürzt; nie als HTML darstellen */
  text: string;
}

export const MAX_NOTES_PER_PR = 10;
export const MAX_NOTE_LENGTH = 200;

const HEADING = /^#{2,4}\s*(?:Deploy|Hinweise zum Deploy)\s*#*\s*$/i;
const ANY_HEADING = /^#{1,6}\s+\S/;
const BULLET = /^\s{0,3}[-*+]\s+(.+)$/;

function kindOf(text: string): DeployNoteKind {
  if (/\bQUINE_[A-Z0-9_]+\b|umgebungsvariable|environment variable|env(?:ironment)? var/i.test(text)) return "env";
  if (/worker\b.*(?:neu\s?start|restart)|(?:neu\s?start|restart).*\bworker/i.test(text)) return "restart-worker";
  if (/migrat/i.test(text)) return "migration";
  return "other";
}

/** Entfernt Steuerzeichen und HTML-Klammern, kürzt auf `MAX_NOTE_LENGTH`. */
function cleanText(raw: string): string {
  // eslint-disable-next-line no-control-regex -- Steuerzeichen aus fremdem Text entfernen
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[<>]/g, "").replace(/\s+/g, " ").trim();
  return text.length > MAX_NOTE_LENGTH ? `${text.slice(0, MAX_NOTE_LENGTH - 1)}…` : text;
}

/**
 * Liest die Hinweise zum Deploy aus dem Text eines Pull Requests: Aufzählungspunkte im Abschnitt „## Deploy“ bzw. „## Hinweise zum Deploy“
 * (bis zur nächsten Überschrift). Ohne diesen Abschnitt gibt es keine Hinweise. Der Text stammt aus freiem PR-Text und ist nicht
 * vertrauenswürdig: höchstens `MAX_NOTES_PER_PR` Hinweise, je höchstens `MAX_NOTE_LENGTH` Zeichen, ohne `<` und `>`.
 */
export function parseDeployNotes(prBody: string | null | undefined): DeployNote[] {
  if (!prBody) return [];
  const notes: DeployNote[] = [];
  let inside = false;
  for (const line of prBody.split(/\r?\n/)) {
    if (HEADING.test(line.trim())) {
      inside = true;
      continue;
    }
    if (!inside) continue;
    if (ANY_HEADING.test(line.trim())) break;
    const text = cleanText(BULLET.exec(line)?.[1] ?? "");
    if (text === "") continue;
    notes.push({ kind: kindOf(text), text });
    if (notes.length >= MAX_NOTES_PER_PR) break;
  }
  return notes;
}
