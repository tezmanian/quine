/**
 * Geänderte Zeilen einer Folgerunde (`review.followUpScope = fix`): Aus der Ausgabe von `git diff -U0 <sinceSha>..HEAD` werden je Datei die
 * Zeilenbereiche der NEUEN Seite (so nummeriert der Reviewer) berechnet. Eine Einfügung weiter oben verschiebt unveränderte Zeilen, sie
 * zählen aber nicht als geändert, weil nur die Hunks der neuen Seite gelten. Reine Funktion; der Server stuft damit Befunde herab.
 */

/** Grenzen (Spiegel von `MAX_CHANGED_FILES` und `MAX_CHANGED_RANGES` im Server): größer = Angabe weglassen bzw. Bereiche zusammenfassen */
export const MAX_CHANGED_FILES = 500;
export const MAX_CHANGED_RANGES = 200;

export type ChangedLines = Record<string, [number, number][]>;

/** Pfad der neuen Seite aus `+++ b/pfad` (auch mit Anführungszeichen); `undefined` bei `/dev/null` (gelöschte Datei) */
function newPath(line: string): string | undefined {
  let path = line.slice(4).trim();
  if (path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (path === "/dev/null") return undefined;
  return path.startsWith("b/") ? path.slice(2) : path;
}

/**
 * Wertet die Diff-Ausgabe aus. Gelöschte Dateien haben keine Bereiche (fehlen im Ergebnis), eine Umbenennung zählt unter dem neuen Pfad
 * (mit Änderungen: deren Hunks; rein umbenannt: ganze Datei ohne Hunks, also kein Eintrag). Ein reiner Löschhunk (`+a,0`) zählt als die
 * eine Zeile an der Stelle `a` (Nachbarschaft der Löschung). Bereiche je Datei sind sortiert und zusammengefasst; mehr als
 * `MAX_CHANGED_RANGES` werden zu einem Bereich vereinigt. Mehr als `MAX_CHANGED_FILES` Dateien: `undefined` (Angabe weglassen).
 */
export function parseChangedLines(diff: string): ChangedLines | undefined {
  const out = new Map<string, [number, number][]>();
  let current: [number, number][] | undefined;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const path = newPath(line);
      current = path === undefined ? undefined : (out.get(path) ?? []);
      if (path !== undefined) out.set(path, current as [number, number][]);
      continue;
    }
    if (current === undefined) continue;
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    // Zählung 0 = nur gelöscht: die Zeile `start` (Stelle der Löschung) gilt als berührt
    const from = Math.max(1, start);
    const to = count === 0 ? from : start + count - 1;
    current.push([from, to]);
  }
  if (out.size > MAX_CHANGED_FILES) return undefined;
  const result: ChangedLines = {};
  for (const [path, ranges] of out) {
    if (ranges.length === 0) continue;
    const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const r of sorted) {
      const last = merged.at(-1);
      if (last !== undefined && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    result[path] = merged.length > MAX_CHANGED_RANGES ? [[merged[0]![0], merged.at(-1)![1]]] : merged;
  }
  return result;
}
