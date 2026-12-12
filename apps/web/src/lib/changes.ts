import type { ChangesFile, ChangesFinding, ChangesRepo } from "./types";

/**
 * Reine Logik des Reiters „Änderungen“: Diff-Text in Zeilen zerlegen, Befunde an die Zeile hängen, Dateien ordnen.
 * Der Diff ist fremder Text: Die Zeilen bleiben Text und werden nie als HTML eingesetzt.
 */

export type DiffLineKind = "hunk" | "add" | "del" | "ctx" | "note";

export interface DiffLine {
  kind: DiffLineKind;
  text: string;
  /** Zeilennummer in der alten bzw. neuen Datei */
  oldNo?: number;
  newNo?: number;
}

/** Mehr Zeilen zeigt die Oberfläche je Datei nicht (Speicher, Darstellung); der Rest wird mit Hinweis weggelassen. */
export const MAX_RENDER_LINES = 4000;
/** Längere Zeilen werden abgeschnitten (Minified-Dateien). */
export const MAX_LINE_CHARS = 2000;

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** Zerlegt die Hunks einer Datei (ab `@@`) in Zeilen mit Nummern. */
export function parseDiff(patch: string, maxLines = MAX_RENDER_LINES): { lines: DiffLine[]; cut: boolean } {
  const lines: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let cut = false;
  for (const raw of patch.split("\n")) {
    if (lines.length >= maxLines) {
      cut = true;
      break;
    }
    const text = raw.length > MAX_LINE_CHARS ? `${raw.slice(0, MAX_LINE_CHARS)}…` : raw;
    const hunk = HUNK.exec(raw);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      lines.push({ kind: "hunk", text });
    } else if (raw.startsWith("+")) {
      lines.push({ kind: "add", text: text.slice(1), newNo });
      newNo += 1;
    } else if (raw.startsWith("-")) {
      lines.push({ kind: "del", text: text.slice(1), oldNo });
      oldNo += 1;
    } else if (raw.startsWith("\\")) {
      lines.push({ kind: "note", text });
    } else {
      lines.push({ kind: "ctx", text: text.startsWith(" ") ? text.slice(1) : text, oldNo, newNo });
      oldNo += 1;
      newNo += 1;
    }
  }
  return { lines, cut };
}

export interface PlacedFindings {
  /** Index der Diff-Zeile → Befunde, die darunter stehen */
  byLine: Map<number, ChangesFinding[]>;
  /** Befunde der Datei ohne Zeilenangabe */
  fileLevel: ChangesFinding[];
  /** Befunde mit einer Zeile, die im gezeigten Diff nicht vorkommt (geändert hat sie sich evtl. nicht, oder der Diff ist gekürzt) */
  outside: ChangesFinding[];
}

/** Hängt die Befunde einer Datei an die Zeile der neuen Fassung; veraltete Befunde kommen nie an eine Zeile. */
export function placeFindings(lines: readonly DiffLine[], findings: readonly ChangesFinding[]): PlacedFindings {
  const byLine = new Map<number, ChangesFinding[]>();
  const fileLevel: ChangesFinding[] = [];
  const outside: ChangesFinding[] = [];
  for (const f of sortFindings(findings)) {
    if (f.line === undefined) {
      fileLevel.push(f);
      continue;
    }
    const at = f.stale ? -1 : lines.findIndex((l) => (l.kind === "add" || l.kind === "ctx") && l.newNo === f.line);
    if (at < 0) {
      outside.push(f);
      continue;
    }
    byLine.set(at, [...(byLine.get(at) ?? []), f]);
  }
  return { byLine, fileLevel, outside };
}

/** Wichtige vor geringen, sonst nach Zeile. */
export function sortFindings<T extends Pick<ChangesFinding, "severity" | "line">>(findings: readonly T[]): T[] {
  return [...findings].sort((a, b) => Number(b.severity === "important") - Number(a.severity === "important") || (a.line ?? 0) - (b.line ?? 0));
}

export interface FindingCounts {
  important: number;
  minor: number;
}

export function countFindings(findings: readonly Pick<ChangesFinding, "severity">[]): FindingCounts {
  return { important: findings.filter((f) => f.severity === "important").length, minor: findings.filter((f) => f.severity === "minor").length };
}

/** Dateien mit wichtigen Befunden zuerst, dann mit geringen, dann der Rest; innerhalb nach Pfad. */
export function orderFiles(files: readonly ChangesFile[]): ChangesFile[] {
  const rank = (f: ChangesFile): number => {
    const c = countFindings(f.findings);
    return c.important > 0 ? 0 : c.minor > 0 ? 1 : 2;
  };
  return [...files].sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

export interface RepoSummary {
  files: number;
  additions: number;
  deletions: number;
  findings: FindingCounts;
}

export function summarize(repo: Pick<ChangesRepo, "files" | "general">): RepoSummary {
  const all = [...repo.files.flatMap((f) => f.findings), ...repo.general];
  return {
    files: repo.files.length,
    additions: repo.files.reduce((n, f) => n + f.additions, 0),
    deletions: repo.files.reduce((n, f) => n + f.deletions, 0),
    findings: countFindings(all),
  };
}

/** Gesamtzustand der CI-Läufe eines Repos: rot vor laufend vor grün; `undefined` = keine Läufe. */
export function ciOverall(checks: ChangesRepo["checks"]): "failed" | "running" | "passed" | undefined {
  if (checks.length === 0) return undefined;
  const ok = new Set(["success", "skipped", "neutral"]);
  if (checks.some((c) => c.status === "completed" && !ok.has(c.conclusion ?? ""))) return "failed";
  if (checks.some((c) => c.status !== "completed")) return "running";
  return "passed";
}

/** Die Köpfe je Repo, die die Person gesehen hat (für „Mergen“: der Server lehnt ab, wenn sich ein Kopf geändert hat). */
export function headsOf(repos: readonly Pick<ChangesRepo, "repoId" | "headSha">[]): Record<string, string> {
  return Object.fromEntries(repos.flatMap((r) => (r.headSha === undefined ? [] : [[r.repoId, r.headSha] as const])));
}
