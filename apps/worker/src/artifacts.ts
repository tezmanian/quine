import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import type { Logger } from "@quine/plugin-sdk";
import { findSecret, type NamedSecret } from "./secrets.js";

/**
 * Artefakte eines Laufs sammeln (Playwright-Berichte, Screenshots, Coverage): Dateien im Klon, die zu den Mustern aus
 * `artifacts.paths` passen. Der Klon stammt vom Agent und ist nicht vertrauenswürdig: Der Baum wird selbst abgegangen (kein
 * Symlink wird verfolgt, `.git`, `.quine` und `node_modules` werden nie betreten), nur reguläre Dateien unter dem Klon werden
 * genommen (`lstat`, `realpath` des Elternordners, `O_NOFOLLOW` beim Öffnen). Der Server prüft alles noch einmal.
 * Keine neue Abhängigkeit: eigener kleiner Glob-Matcher und ein kleiner ZIP-Schreiber (STORE/DEFLATE mit `node:zlib`).
 */

export const DEFAULT_ARTIFACT_MAX_BYTES = 50 * 1024 * 1024;
export const MAX_ARTIFACT_FILES = 2000;
export const MAX_ARTIFACT_GLOBS = 20;
export const MAX_ARTIFACT_GLOBS_LENGTH = 2000;
const MAX_GLOB_LENGTH = 200;
const MAX_PATH_LENGTH = 500;
const MAX_SEGMENT_LENGTH = 200;
/** Ordner, die nie betreten werden */
const SKIPPED_DIRS = new Set([".git", ".quine", "node_modules"]);
/** Höchstzahl der besuchten Einträge beim Abgehen des Baums (Schutz vor riesigen Klonen) */
const MAX_VISITED = 200_000;
const MAX_DEPTH = 40;

// ---- Muster -----------------------------------------------------------------

/** Prüft ein Muster (gespiegelt aus `validateArtifactGlob` des Servers); liefert die Meldung oder `null`. */
export function validateGlob(pattern: string): string | null {
  if (pattern.length > MAX_GLOB_LENGTH) return `höchstens ${MAX_GLOB_LENGTH} Zeichen`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(pattern)) return "Steuerzeichen";
  if (pattern.includes("\\")) return "Backslash";
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) return "nicht relativ";
  if (pattern.endsWith("/")) return "endet mit /";
  for (const segment of pattern.split("/")) {
    if (segment === "") return "leeres Segment";
    if (segment === "." || segment === "..") return ". oder .. im Pfad";
    if (!/^[A-Za-z0-9._\-*?]+$/.test(segment)) return "unzulässige Zeichen";
    if (segment.includes("**") && segment !== "**") return "** nur als ganzes Segment";
    if (segment === ".git" || segment === ".quine") return `Segment ${segment}`;
  }
  return null;
}

/**
 * `artifacts.paths` lesen: Zeilenliste (getrimmt, leere und doppelte weg). Ungültig (zu lang, zu viele, ein ungültiges Muster):
 * keine Muster und ein Hinweis (fail closed; der Server prüft schon). Nicht gesetzt oder leer: keine Muster, kein Hinweis.
 */
export function parseArtifactGlobs(raw: unknown): { globs: string[]; error?: string } {
  if (raw === undefined || raw === null || raw === "") return { globs: [] };
  if (typeof raw !== "string") return { globs: [], error: "artifacts.paths ist kein Text" };
  if (raw.length > MAX_ARTIFACT_GLOBS_LENGTH) return { globs: [], error: "artifacts.paths ist zu lang" };
  const globs = [...new Set(raw.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== ""))];
  if (globs.length > MAX_ARTIFACT_GLOBS) return { globs: [], error: `artifacts.paths hat mehr als ${MAX_ARTIFACT_GLOBS} Muster` };
  for (const g of globs) {
    const reason = validateGlob(g);
    if (reason) return { globs: [], error: `artifacts.paths: ungültiges Muster (${reason})` };
  }
  return { globs };
}

/** Ein Segment (ohne `/`) gegen ein Segmentmuster mit `*` und `?` */
export function matchSegment(pattern: string, text: string): boolean {
  // Iterativ mit Rücksprung für das letzte `*` (kein Regex: keine Backtracking-Explosion)
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    const c = pattern[p];
    if (p < pattern.length && (c === "?" || c === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && c === "*") {
      star = p++;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Pfad (Segmente) gegen Muster (Segmente); `**` steht für null oder mehr Segmente. */
export function matchGlob(pattern: string, path: string): boolean {
  const pat = pattern.split("/");
  const segs = path.split("/");
  const memo = new Map<number, boolean>();
  const go = (i: number, j: number): boolean => {
    const key = i * (segs.length + 1) + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let result: boolean;
    if (i === pat.length) result = j === segs.length;
    else if (pat[i] === "**") result = go(i + 1, j) || (j < segs.length && go(i, j + 1));
    else result = j < segs.length && matchSegment(pat[i] as string, segs[j] as string) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

/** Kann unter dem Ordner `dir` (Segmente) noch eine Datei zum Muster passen? Sonst wird er nicht betreten. */
export function couldMatchInside(pattern: string[], dir: string[]): boolean {
  const go = (i: number, j: number): boolean => {
    if (j === dir.length) return i < pattern.length; // das Muster verlangt noch etwas unterhalb
    if (i === pattern.length) return false;
    if (pattern[i] === "**") return true;
    return matchSegment(pattern[i] as string, dir[j] as string) && go(i + 1, j + 1);
  };
  return go(0, 0);
}

// ---- Pfade (gespiegelt aus `validateArtifactPath` des Servers) ---------------------

export function validArtifactPath(path: string): boolean {
  if (path.length === 0 || path.length > MAX_PATH_LENGTH) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\:]/.test(path) || path.startsWith("/")) return false;
  return path.split("/").every((s) => s !== "" && s !== "." && s !== ".." && s.length <= MAX_SEGMENT_LENGTH && s === s.trim() && s !== ".git" && s !== ".quine");
}

// ---- Sammeln --------------------------------------------------------------------

export interface CollectInput {
  /** Wurzel des Klons auf dem Host */
  dir: string;
  globs: readonly string[];
  /** Höchstsumme der Dateigrößen (entpackt) */
  maxBytes: number;
  maxFiles: number;
  /** Bekannte Secrets: Dateien mit einem Wert (in einer Form) werden ausgelassen */
  secrets?: readonly NamedSecret[];
  /** Vom Worker erzeugte Dateien (Vorschau-Bilder): zählen zuerst, haben also Vorrang vor Berichten aus dem Klon */
  extraFiles?: readonly { path: string; data: Buffer }[];
  log?: Logger;
}

export interface CollectResult {
  /** ZIP der gesammelten Dateien; `undefined`, wenn nichts gesammelt wurde */
  zip: Buffer | undefined;
  files: number;
  bytes: number;
  /** Wegen der Grenzen (Größe/Anzahl) nicht aufgenommene Dateien */
  omittedByLimit: number;
  /** Ausgelassen wegen eines bekannten Secrets: nur Pfad und Name des Secrets */
  omittedBySecret: { path: string; secret: string }[];
  /** Ausgelassen wegen Name, Art oder Lesefehler */
  omittedOther: number;
  /** Hinweise für das Live-Log (keine Werte) */
  notices: string[];
}

export async function collectArtifacts(input: CollectInput): Promise<CollectResult> {
  const result: CollectResult = { zip: undefined, files: 0, bytes: 0, omittedByLimit: 0, omittedBySecret: [], omittedOther: 0, notices: [] };
  const patterns = input.globs.filter((g) => validateGlob(g) === null);
  const extra = input.extraFiles ?? [];
  if (patterns.length === 0 && extra.length === 0) return result;
  const root = await realpath(input.dir);
  const split = patterns.map((g) => g.split("/"));

  // 1. Baum abgehen: nur Pfade, die zu einem Muster passen
  const candidates: string[] = [];
  let visited = 0;
  let truncated = false;
  const walk = async (rel: string[], depth: number): Promise<void> => {
    if (truncated || depth > MAX_DEPTH) return;
    let entries;
    try {
      entries = await readdir(join(root, ...rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++visited > MAX_VISITED) {
        truncated = true;
        return;
      }
      if (entry.isSymbolicLink()) continue; // nie folgen, nie aufnehmen
      const next = [...rel, entry.name];
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        if (split.some((p) => couldMatchInside(p, next))) await walk(next, depth + 1);
      } else if (entry.isFile()) {
        const path = next.join("/");
        // `preview/` gehört der Vorschau (der Server lehnt anderes dort ab): Dateien des Klons dort werden nie aufgenommen
        if (patterns.some((g) => matchGlob(g, path)) && !path.startsWith("preview/")) candidates.push(path);
      }
    }
  };
  if (patterns.length > 0) await walk([], 0);
  if (truncated) result.notices.push("Artefakte: Der Klon hat zu viele Einträge, die Suche wurde abgebrochen");

  // 2. Prüfen und lesen (sortiert, bei Erreichen der Grenze ist Schluss: der Rest wird nur gezählt)
  candidates.sort();
  const taken: { path: string; data: Buffer }[] = [];
  let limitHit = false;
  // Dateien des Workers zuerst (Vorrang): gleiche Prüfung von Pfad, Grenzen und Secrets wie bei Dateien aus dem Klon
  for (const file of extra) {
    if (!validArtifactPath(file.path)) {
      result.omittedOther++;
      continue;
    }
    if (taken.length >= input.maxFiles || result.bytes + file.data.length > input.maxBytes) {
      result.omittedByLimit++;
      continue;
    }
    const hit = input.secrets && input.secrets.length > 0 ? findSecret(file.data, input.secrets) : undefined;
    if (hit !== undefined) {
      result.omittedBySecret.push({ path: file.path, secret: hit });
      continue;
    }
    taken.push(file);
    result.bytes += file.data.length;
  }
  for (const path of candidates) {
    if (limitHit) {
      result.omittedByLimit++;
      continue;
    }
    if (!validArtifactPath(path)) {
      result.omittedOther++;
      continue;
    }
    let data: Buffer;
    try {
      const abs = resolve(root, ...path.split("/"));
      if (!abs.startsWith(root + sep)) throw new Error("außerhalb");
      const parent = await realpath(resolve(abs, ".."));
      if (parent !== root && !parent.startsWith(root + sep)) throw new Error("außerhalb");
      const info = await lstat(abs);
      if (!info.isFile()) throw new Error("keine reguläre Datei");
      if (taken.length >= input.maxFiles || result.bytes + info.size > input.maxBytes) {
        limitHit = true;
        result.omittedByLimit++; // die folgenden zählt der Zweig oben
        continue;
      }
      const handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await handle.stat();
        if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev || opened.size !== info.size) throw new Error("hat sich geändert");
        data = await handle.readFile();
      } finally {
        await handle.close();
      }
      if (data.length !== info.size || result.bytes + data.length > input.maxBytes) throw new Error("hat sich geändert");
    } catch (error) {
      result.omittedOther++;
      input.log?.debug("Artefakt übersprungen", { message: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const secret = input.secrets && input.secrets.length > 0 ? findSecret(data, input.secrets) : undefined;
    if (secret !== undefined) {
      result.omittedBySecret.push({ path, secret });
      continue;
    }
    taken.push({ path, data });
    result.bytes += data.length;
  }
  result.files = taken.length;
  if (taken.length > 0) result.zip = writeZip(taken);

  if (result.omittedByLimit > 0) result.notices.push(`Artefakte: Grenze erreicht (${Math.round(input.maxBytes / (1024 * 1024))} MB bzw. ${input.maxFiles} Dateien), ${result.omittedByLimit} ${result.omittedByLimit === 1 ? "Datei" : "Dateien"} ausgelassen`);
  for (const s of result.omittedBySecret.slice(0, 20)) result.notices.push(`Artefakt ausgelassen, enthält das Secret ${s.secret}: ${s.path}`);
  if (result.omittedBySecret.length > 20) result.notices.push(`Artefakte: weitere ${result.omittedBySecret.length - 20} Dateien wegen Secrets ausgelassen`);
  if (result.omittedOther > 0) result.notices.push(`Artefakte: ${result.omittedOther} ${result.omittedOther === 1 ? "Datei" : "Dateien"} übersprungen (Name, Art oder Lesefehler)`);
  return result;
}

// ---- ZIP ------------------------------------------------------------------------

/** ZIP im Speicher: je Datei DEFLATE, wenn es kleiner wird, sonst STORE; Namen in UTF-8, keine Symlinks, kein Zip64 (Grenze 4 GB). */
export function writeZip(files: readonly { path: string; data: Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, "utf8");
    const crc = crc32(f.data) >>> 0;
    const deflated = f.data.length > 0 ? deflateRawSync(f.data) : f.data;
    const useDeflate = deflated.length < f.data.length;
    const stored = useDeflate ? deflated : f.data;
    const method = useDeflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, stored);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE((3 << 8) | 20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(stored.length, 20);
    cen.writeUInt32LE(f.data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + stored.length;
  }
  const cenBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cenBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cenBuf, end]);
}
