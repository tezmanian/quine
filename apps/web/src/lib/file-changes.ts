import type { HistoryEntry } from "./types";

export interface ChangedFile {
  path: string;
  /** Wie oft die Datei gemeldet wurde (Agent und Worker melden sie beide; die Anzeige fasst zusammen) */
  reports: number;
}

/** Einheitlicher Pfad: relativ zum Klon, Schrägstriche vorwärts, ohne `./` und ohne `/workspace/`. */
export function normalizePath(path: string): string {
  let p = path.trim().replace(/\\/g, "/");
  p = p.replace(/^\/workspace\//, "").replace(/^(\.\/)+/, "");
  return p;
}

/**
 * Fasst die `file_change`-Ereignisse eines Laufs zusammen: jede Datei einmal, in der Reihenfolge des ersten Auftretens
 * (Entscheidung 0010, Punkt 6: Agent und Worker melden dieselbe Datei; der Server speichert unverändert, die Anzeige
 * entfernt Doppelte). Dateien unter `.quine/` gehören dem Worker und werden nicht gezeigt.
 */
export function summarizeFileChanges(entries: readonly HistoryEntry[]): ChangedFile[] {
  const seen = new Map<string, ChangedFile>();
  for (const { event } of entries) {
    if (event.type !== "file_change") continue;
    const path = normalizePath(event.path);
    if (path === "" || path === ".quine" || path.startsWith(".quine/")) continue;
    const existing = seen.get(path);
    if (existing) existing.reports += 1;
    else seen.set(path, { path, reports: 1 });
  }
  return [...seen.values()];
}
