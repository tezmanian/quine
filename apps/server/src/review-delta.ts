import type { ScmProvider } from "@quine/plugin-sdk";
import { createHash } from "node:crypto";
import { canDiff, MAX_FILE_BYTES, MAX_TOTAL_BYTES, type DiffFile, type ScmDiff } from "./review-diff.js";

/**
 * Delta-Review nach einem Merge von main (`review.deltaAfterMerge`): Reine Funktionen, die den eigenen Diff des PR vor und nach dem
 * Merge vergleichen. Der Diff wird je Datei in Hunks zerlegt; ein Hunk ist über seine +/- Zeilen bestimmt (Zeilennummern und
 * Kontextzeilen zählen nicht), damit ein von main nur verschobener Hunk gleich bleibt. Gespeichert wird je Hunk nur ein kurzer Hash.
 *
 * Ergebnis von `classifyDelta`:
 *  - `unchanged`: dieselben Hunks in denselben Dateien: kein Review nötig.
 *  - `conflict-only`: Abweichungen nur in Dateien, die schon vorher zum PR gehörten und die auch main geändert hat (Konfliktstellen).
 *  - `full`: alles andere (neuer oder geänderter eigener Code, fehlender Stand). Im Zweifel immer `full`.
 */

/** Höchstzahl Dateien, für die Hunks gemerkt werden (darüber ist der Stand nicht verlässlich: volles Review) */
export const MAX_HUNK_FILES = 300;
/** Höchstzahl Hunks je Datei im gemerkten Stand */
export const MAX_HUNKS_PER_FILE = 200;
/** Zeichen des Hashes je Hunk */
const HASH_LENGTH = 12;
/** Höchstlänge des Patches je Datei und insgesamt im Delta-Auftrag (Zeichen) */
export const MAX_DELTA_FILE_CHARS = 6000;
export const MAX_DELTA_TOTAL_CHARS = 30_000;
export const MAX_DELTA_FILES = 30;

/** Gemerkter Stand des eigenen Diffs: Hashes der normalisierten Hunks je Datei */
export type HunkMap = Record<string, string[]>;

export interface DeltaChange {
  file: string;
  patch: string;
}

export type DeltaClass = { kind: "unchanged" } | { kind: "conflict-only"; files: string[] } | { kind: "full" };

/** Zerlegt den Patch einer Datei (ab `@@`) in Hunks (je Hunk die Zeilen ab dem Kopf). */
export function splitHunks(patch: string): string[][] {
  const hunks: string[][] = [];
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) hunks.push([line]);
    else hunks.at(-1)?.push(line);
  }
  return hunks;
}

/** Hash eines Hunks über seine geänderten Zeilen (`+`/`-`), ohne Kopf und Kontext. */
export function hunkHash(hunk: readonly string[]): string {
  const changed = hunk.slice(1).filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("\\"));
  return createHash("sha256").update(changed.join("\n")).digest("hex").slice(0, HASH_LENGTH);
}

/**
 * Der Diff ist verlässlich genug für den Vergleich: nicht gekürzt, jede Datei mit vollständigem Patch (keine Binärdatei, kein
 * fehlender Patch), nicht zu viele Dateien. Sonst `undefined`.
 */
export function hunksOf(diff: Pick<ScmDiff, "files" | "truncated" | "omittedFiles">): HunkMap | undefined {
  if (diff.truncated || (diff.omittedFiles ?? 0) > 0 || diff.files.length > MAX_HUNK_FILES) return undefined;
  const out: HunkMap = {};
  for (const f of diff.files as readonly DiffFile[]) {
    if (f.truncated === true || f.binary === true || f.patch === undefined) return undefined;
    const hunks = splitHunks(f.patch);
    if (hunks.length > MAX_HUNKS_PER_FILE) return undefined;
    out[f.path] = hunks.map(hunkHash).sort();
  }
  return out;
}

const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** Dateien, deren Hunks sich unterscheiden (auch hinzugekommene oder weggefallene Dateien), sortiert */
export function differingFiles(prev: HunkMap, now: HunkMap): string[] {
  const all = new Set([...Object.keys(prev), ...Object.keys(now)]);
  return [...all].filter((f) => !same(prev[f] ?? [], now[f] ?? []) || (f in prev) !== (f in now)).sort();
}

/**
 * Ordnet die Änderung des eigenen Diffs ein. `mainChanged`: Dateien, die seit dem zuletzt geprüften Kopf (auch) von main geändert wurden.
 * Fehlt der alte Stand, ist es `full`.
 */
export function classifyDelta(prev: HunkMap | undefined, now: HunkMap | undefined, mainChanged: ReadonlySet<string>): DeltaClass {
  if (prev === undefined || now === undefined) return { kind: "full" };
  const diff = differingFiles(prev, now);
  if (diff.length === 0) return { kind: "unchanged" };
  // Eine Datei, die der PR vorher nicht änderte, ist neuer eigener Code; eine Datei ohne Änderung von main ist eigene Änderung.
  if (diff.length > MAX_DELTA_FILES || diff.some((f) => !(f in prev) || !mainChanged.has(f))) return { kind: "full" };
  return { kind: "conflict-only", files: diff };
}

/**
 * Die geänderten Stellen als Daten für den Delta-Review: je abweichender Datei nur die Hunks, deren Hash im gemerkten Stand `prev`
 * nicht (als Multimenge) vorkommt, mit ihren `@@`-Köpfen, gekürzt (fremder Text, der Prompt entschärft ihn). Fielen Hunks weg, steht
 * am Ende eine Zeile `# N earlier hunk(s) of this file are no longer present`. Ohne Stand: der ganze Patch.
 */
export function deltaChanges(diff: Pick<ScmDiff, "files">, files: readonly string[], prev?: HunkMap): DeltaChange[] {
  const out: DeltaChange[] = [];
  let total = 0;
  for (const file of files) {
    const full = diff.files.find((f) => f.path === file)?.patch ?? "";
    let patch = full;
    if (prev !== undefined) {
      const left = new Map<string, number>();
      for (const h of prev[file] ?? []) left.set(h, (left.get(h) ?? 0) + 1);
      const kept: string[] = [];
      for (const hunk of splitHunks(full)) {
        const hash = hunkHash(hunk);
        const n = left.get(hash) ?? 0;
        if (n > 0) left.set(hash, n - 1);
        else kept.push(...hunk);
      }
      const gone = [...left.values()].reduce((a, b) => a + b, 0);
      if (gone > 0) kept.push(`# ${gone} earlier hunk(s) of this file are no longer present`);
      patch = kept.join("\n");
    }
    const room = Math.max(0, Math.min(MAX_DELTA_FILE_CHARS, MAX_DELTA_TOTAL_CHARS - total));
    const clipped = patch.length > room ? `${patch.slice(0, room)}\n… (gekürzt)` : patch;
    total += Math.min(patch.length, room);
    out.push({ file: file.slice(0, 300), patch: clipped });
  }
  return out;
}

/**
 * Holt den eigenen Diff des PR über `getPullRequestDiff` des SCM-Plugins (nur per Duck-Typing, das SDK hat die Methode nicht) und
 * zerlegt ihn. `undefined`, wenn das Plugin keine Patches liefert oder der Diff nicht verlässlich ist (gekürzt, Binärdatei, zu viele
 * Dateien); Fehler des Plugins werfen. Mit `headSha`: nur, wenn der Diff genau zu diesem Kopf gehört.
 */
export async function fetchOwnDiff(scm: ScmProvider, repoUrl: string, number: number, headSha?: string): Promise<{ diff: ScmDiff; hunks: HunkMap } | undefined> {
  if (!canDiff(scm)) return undefined;
  const diff = await scm.getPullRequestDiff(repoUrl, number, { maxFiles: MAX_HUNK_FILES + 1, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES });
  if (headSha !== undefined && diff.headSha !== headSha) return undefined;
  const hunks = hunksOf(diff);
  return hunks === undefined ? undefined : { diff, hunks };
}
