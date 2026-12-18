/**
 * Geänderte Zeilen einer Folgerunde (`review.followUpScope = fix`): Aus der Ausgabe von `git diff -U0 <sinceSha>..HEAD` werden je Datei die
 * Zeilenbereiche der NEUEN Seite (so nummeriert der Reviewer) berechnet. Eine Einfügung weiter oben verschiebt unveränderte Zeilen, sie
 * zählen aber nicht als geändert, weil nur die Hunks der neuen Seite gelten. Reine Funktion; der Server stuft damit Befunde herab.
 */

/** Grenzen (Spiegel von `MAX_CHANGED_FILES` und `MAX_CHANGED_RANGES` im Server): größer = Angabe weglassen bzw. Bereiche zusammenfassen */
export const MAX_CHANGED_FILES = 500;
export const MAX_CHANGED_RANGES = 200;

export type ChangedLines = Record<string, [number, number][]>;

/**
 * Commit, seit dem eine Folgerunde die geänderten Zeilen liest, oder `undefined`, wenn nichts zu lesen ist: erste Runde (bzw. kein
 * `followUp` bei `full`), PR-Gruppe (`members`, ein `sinceSha` passt nicht für alle Repos) und kein gültiger Commit-Hash (geht als
 * Argument an git, deshalb nur Hex).
 */
export function followUpSinceSha(review: { followUp?: { round: string; sinceSha?: string }; members?: unknown[] } | undefined): string | undefined {
  const followUp = review?.followUp;
  if (followUp?.round !== "follow-up" || (review?.members ?? []).length > 0) return undefined;
  const sha = followUp.sinceSha ?? "";
  return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : undefined;
}

/** Pfad der neuen Seite aus `+++ b/pfad` (auch mit Anführungszeichen); `undefined` bei `/dev/null` (gelöschte Datei) */
function newPath(line: string): string | undefined {
  return sidePath(line.slice(4), "b/");
}

/** Pfad einer Seite (`a/pfad`, `b/pfad`, auch mit Anführungszeichen); `undefined` bei `/dev/null` */
function sidePath(raw: string, prefix: "a/" | "b/"): string | undefined {
  let path = raw.trim();
  if (path.startsWith('"') && path.endsWith('"')) {
    path = path.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  if (path === "/dev/null") return undefined;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Beide Pfade aus `Binary files a/x and b/y differ`; bei nicht eindeutig lesbarem Pfad gibt es keinen Eintrag */
function binaryPaths(line: string): string[] {
  const m = /^Binary files (.+?) and (.+) differ$/.exec(line);
  if (!m) return [];
  const left = m[1]!;
  const right = m[2]!;
  const okLeft = left === "/dev/null" || left.startsWith("a/") || left.startsWith('"a/');
  const okRight = right === "/dev/null" || right.startsWith("b/") || right.startsWith('"b/');
  if (!okLeft || !okRight) return [];
  return [sidePath(left, "a/"), sidePath(right, "b/")].filter((p): p is string => p !== undefined);
}

/**
 * Wertet die Diff-Ausgabe aus. Gelöschte und binär geänderte Dateien erscheinen mit leerer Liste `[]` (= Datei geändert, keine Zeilen); mit
 * --no-renames ist eine Umbenennung Löschung plus Neuanlage, beide Pfade zählen. Reine Moduswechsel ohne Hunks bleiben ohne Eintrag. Ein reiner Löschhunk (`+a,0`) zählt als die
 * eine Zeile an der Stelle `a` (Nachbarschaft der Löschung). Bereiche je Datei sind sortiert und zusammengefasst; mehr als
 * `MAX_CHANGED_RANGES` werden zu einem Bereich vereinigt. Mehr als `MAX_CHANGED_FILES` Dateien: `undefined` (Angabe weglassen).
 */
export function parseChangedLines(diff: string): ChangedLines | undefined {
  const out = new Map<string, [number, number][]>();
  let current: [number, number][] | undefined;
  let oldPath: string | undefined;
  let inHeader = true;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      current = undefined;
      oldPath = undefined;
      continue;
    }
    if (inHeader && line.startsWith("--- ")) {
      oldPath = sidePath(line.slice(4), "a/");
      continue;
    }
    if (inHeader && line.startsWith("+++ ")) {
      const path = newPath(line);
      if (path === undefined) {
        // gelöschte Datei: Eintrag mit leerer Liste (zählt als „Datei geändert“)
        current = undefined;
        if (oldPath !== undefined && !out.has(oldPath)) out.set(oldPath, []);
      } else {
        current = out.get(path) ?? [];
        out.set(path, current);
      }
      continue;
    }
    if (inHeader && line.startsWith("Binary files ")) {
      for (const p of binaryPaths(line)) if (!out.has(p)) out.set(p, []);
      continue;
    }
    if (line.startsWith("@@")) inHeader = false;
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
    if (ranges.length === 0) {
      // gelöschte oder binär geänderte Datei: leere Liste = Datei geändert
      result[path] = [];
      continue;
    }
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
