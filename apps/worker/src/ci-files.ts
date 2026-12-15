import { scanForSecrets, type NamedSecret, type SecretPatternMode } from "./secrets.js";

/**
 * CI-Dateien zurückhalten (Entscheidung 0045, Baustein A).
 *
 * Mit `ci.allowChanges = off` (Standard) committet der Worker keine eigenen Änderungen des Agenten an `.github/workflows/**`, `.gitlab-ci.yml`
 * und `.gitlab/ci/**`: Er stellt die Dateien auf den Stand der Basis zurück und meldet den Diff als Vorschlag. Dieses Modul enthält die reine
 * Logik (Pfaderkennung, Vorschlag mit Secret-Prüfung und Kürzung); die Git-Schritte stehen in `push.ts`.
 */

/** Obergrenze des Diffs im Vorschlag (Zeichen, ca. 20 KB); der vollständige Diff geht ins Lauf-Protokoll */
export const CI_PROPOSAL_MAX_CHARS = 20_000;
/** Obergrenze des vollständigen Diffs für das Lauf-Protokoll (Zeichen) */
export const CI_FULL_DIFF_MAX_CHARS = 400_000;

/**
 * Ist `path` (Pfad aus Git, `/`-getrennt, relativ zur Wurzel des Repos) eine CI-Datei im Sinne der Entscheidung?
 * Erfasst: `.github/workflows/**`, `.gitlab-ci.yml`, `.gitlab/ci/**`. Der Vergleich ignoriert die Groß-/Kleinschreibung (auf Dateisystemen
 * ohne Unterscheidung wäre `.GitHub/Workflows` derselbe Ordner): im Zweifel wird zu viel zurückgehalten, nie zu wenig. Die Ordner selbst
 * (`.github/workflows`, `.gitlab/ci`) und `.github`/`.gitlab` als Datei oder Verknüpfung zählen mit, weil sie den Ordner ersetzen würden.
 */
export function isCiPath(path: string): boolean {
  const p = path.replace(/^\n+/, "").replace(/\\/g, "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "").toLowerCase();
  if (p === ".gitlab-ci.yml" || p === ".github" || p === ".gitlab") return true;
  return p === ".github/workflows" || p.startsWith(".github/workflows/") || p === ".gitlab/ci" || p.startsWith(".gitlab/ci/");
}

/** Vorschlag für das Ergebnis des Jobs (`ciProposal`): Pfade, Diff (geprüft, gekürzt), Hinweis */
export interface CiProposal {
  files: string[];
  diff: string;
  truncated: boolean;
  note?: string;
}

export interface CiHold {
  /** Vorschlag für PR-Text und Ticket */
  proposal: CiProposal;
  /** Vollständiger Diff für das Lauf-Protokoll; leer, wenn er ein Secret enthielt oder nicht lesbar war */
  fullDiff: string;
}

/** Kürzt an einer Zeilengrenze auf höchstens `max` Zeichen */
export function clipDiff(diff: string, max: number = CI_PROPOSAL_MAX_CHARS): { text: string; truncated: boolean } {
  if (diff.length <= max) return { text: diff, truncated: false };
  const cut = diff.slice(0, max);
  const lastNewline = cut.lastIndexOf("\n");
  return { text: lastNewline > 0 ? cut.slice(0, lastNewline + 1) : cut, truncated: true };
}

const label = (path: string): string => path.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, "?").slice(0, 200);

/**
 * Baut den Vorschlag aus dem Diff der zurückgehaltenen Dateien. Mit Secret-Treffer (bekannte Werte immer, Muster außer bei
 * `secrets.patterns = off`) wird der Diff nicht eingefügt, nur ein Hinweis mit den Namen der Muster. Gibt nie einen Wert zurück.
 */
export function buildCiHold(input: { files: readonly string[]; diff: string; secrets: readonly NamedSecret[]; mode: SecretPatternMode; diffUnreadable?: boolean }): CiHold {
  const files = [...new Set(input.files)].sort().slice(0, 200).map(label);
  if (input.diffUnreadable) return { proposal: { files, diff: "", truncated: false, note: "Der Diff der zurückgehaltenen Dateien war nicht lesbar." }, fullDiff: "" };
  const hit = scanForSecrets(input.diff, input.secrets, input.mode);
  if (hit.known !== undefined || hit.patterns.length > 0) {
    const what = hit.known !== undefined ? `bekanntes Secret (${hit.known})` : `Secret-Muster (${hit.patterns.join(", ")})`;
    return { proposal: { files, diff: "", truncated: false, note: `Der Diff wurde nicht eingefügt: Er enthält ein ${what}.` }, fullDiff: "" };
  }
  const { text, truncated } = clipDiff(input.diff);
  const full = input.diff.length > CI_FULL_DIFF_MAX_CHARS ? input.diff.slice(0, CI_FULL_DIFF_MAX_CHARS) : input.diff;
  return { proposal: { files, diff: text, truncated }, fullDiff: full };
}

/** Fasst die Vorschläge mehrerer Repos zusammen (Pfade und Diffs hintereinander, erneut gekürzt) */
export function mergeCiHolds(holds: readonly CiHold[]): CiHold | undefined {
  if (holds.length === 0) return undefined;
  if (holds.length === 1) return holds[0];
  const files = [...new Set(holds.flatMap((h) => h.proposal.files))].slice(0, 200);
  const notes = holds.map((h) => h.proposal.note).filter((n): n is string => n !== undefined);
  const clipped = clipDiff(holds.map((h) => h.proposal.diff).join(""));
  const fullDiff = holds.map((h) => h.fullDiff).join("");
  return { proposal: { files, diff: clipped.text, truncated: clipped.truncated || holds.some((h) => h.proposal.truncated), ...(notes.length > 0 ? { note: notes.join(" ").slice(0, 500) } : {}) }, fullDiff };
}
