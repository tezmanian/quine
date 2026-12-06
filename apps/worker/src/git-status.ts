import type { Logger, Workspace } from "@quine/plugin-sdk";

/** Git-Befehle des Workers auf dem Klon laufen immer so (Entscheidung 0007, Punkt 6): keine Hooks des Klons, kein fsmonitor. */
export const SAFE_GIT = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"] as const;

/** Mehr Dateien melden wir nicht einzeln: Ein Lauf mit Zehntausenden Änderungen ist ohnehin ein Fehler. */
export const MAX_CHANGED_FILES = 1000;

/**
 * Wertet die Ausgabe von `git status --porcelain -z` aus: ein Eintrag `XY pfad` je NUL-getrenntem Teil; bei
 * Umbenennen und Kopieren (`R`, `C`) folgt als nächster Teil der alte Pfad. Pfade sind roh (nicht in Anführungszeichen),
 * also auch mit Leerzeichen, Umlauten und Zeilenumbrüchen heil. Ergebnis: alle betroffenen Pfade, ohne Doppelte, in der
 * Reihenfolge des Auftretens (bei einer Umbenennung neuer und alter Pfad).
 */
export function parsePorcelainZ(output: string): string[] {
  const parts = output.split("\0");
  const paths: string[] = [];
  const seen = new Set<string>();
  const add = (p: string): void => {
    if (p !== "" && !seen.has(p)) {
      seen.add(p);
      paths.push(p);
    }
  };
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] ?? "";
    if (entry.length < 4 || entry[2] !== " ") continue; // „XY “ plus mindestens ein Zeichen Pfad
    const status = entry.slice(0, 2);
    add(entry.slice(3));
    if (status.includes("R") || status.includes("C")) {
      i += 1; // der alte Pfad
      add(parts[i] ?? "");
    }
  }
  return paths;
}

export interface ChangedFiles {
  paths: string[];
  /** `true`, wenn mehr als `MAX_CHANGED_FILES` Dateien betroffen sind und die Liste gekürzt wurde */
  truncated: boolean;
}

/**
 * Geänderte Dateien im Klon: `git status --porcelain` (mit `-z` und allen einzelnen Dateien in neuen Ordnern),
 * im Container der Sandbox ausgeführt. Scheitert Git, ist das Ergebnis `undefined` (der Lauf gilt trotzdem als erfolgreich).
 */
export async function changedFiles(ws: Workspace, log: Logger): Promise<ChangedFiles | undefined> {
  const result = await ws.exec([...SAFE_GIT, "status", "--porcelain", "-z", "--untracked-files=all"], { timeoutMs: 60_000 });
  if (result.code !== 0) {
    log.warn("git status im Klon ist fehlgeschlagen; geänderte Dateien werden nicht gemeldet", { code: result.code, stderr: result.stderr.slice(0, 200) });
    return undefined;
  }
  const all = parsePorcelainZ(result.stdout);
  return { paths: all.slice(0, MAX_CHANGED_FILES), truncated: all.length > MAX_CHANGED_FILES };
}
