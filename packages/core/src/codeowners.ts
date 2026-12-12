/**
 * CODEOWNERS (GitHub-Format): Parser und Zuordnung Datei → Besitzer. Reine Funktionen ohne Ein- und Ausgabe.
 *
 * Musterlogik wie bei GitHub (angelehnt an .gitignore): ein führender `/` verankert an der Wurzel, ein Muster mit `/` in der Mitte
 * ist ebenfalls verankert, sonst trifft es in jeder Tiefe; ein abschließender `/` trifft nur Verzeichnisse (und alles darin);
 * `*` steht für beliebig viele Zeichen außer `/`, `**` über Verzeichnisgrenzen, `?` für ein Zeichen, `\` maskiert. Pfade werden
 * exakt (mit Groß-/Kleinschreibung) verglichen; `docs/*` trifft wie bei GitHub nur Dateien direkt in `docs/`. Die letzte passende Regel gewinnt. Nicht unterstützt (wie bei GitHub): `!` und
 * Zeichenklassen `[...]`; solche Zeilen werden übersprungen und als Hinweis gemeldet.
 *
 * Der Text ist fremd (Repo-Inhalt): Größen- und Anzahlgrenzen, keine Rückschlüsse außer dem, was syntaktisch gültig ist.
 */

export const MAX_CODEOWNERS_BYTES = 64 * 1024;
export const MAX_CODEOWNERS_RULES = 5000;
const MAX_PATTERN = 300;
const MAX_PATH = 1000;
const MAX_OWNERS_PER_RULE = 50;
const MAX_NOTICES = 20;

export type CodeownerKind = "user" | "team" | "email";

export interface Codeowner {
  /** Login (ohne `@`), Team (`org/team`, ohne `@`) oder E-Mail-Adresse, wie im Text geschrieben */
  ref: string;
  kind: CodeownerKind;
}

export interface CodeownersRule {
  /** Muster wie geschrieben */
  pattern: string;
  /** Leer: bewusst ohne Zuständigen (hebt frühere Regeln auf) */
  owners: Codeowner[];
  /** Zeilennummer (ab 1) */
  line: number;
}

export interface ParsedCodeowners {
  rules: CodeownersRule[];
  /** Kurze Hinweise zu übersprungenen Zeilen (höchstens 20) */
  notices: string[];
}

const LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const TEAM = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9_.-]{1,100}$/;
const EMAIL = /^[^\s@/\\]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,}$/;

/** Ein Besitzer-Token; `undefined`, wenn es kein gültiger Besitzer ist */
export function parseOwner(token: string): Codeowner | undefined {
  if (token.startsWith("@")) {
    const rest = token.slice(1);
    if (LOGIN.test(rest)) return { ref: rest, kind: "user" };
    if (TEAM.test(rest)) return { ref: rest, kind: "team" };
    return undefined;
  }
  if (EMAIL.test(token)) return { ref: token, kind: "email" };
  return undefined;
}

/** Zeile ohne Kommentar in Token zerlegen; `\ ` (maskiertes Leerzeichen) und `\#` bleiben im Muster */
function tokens(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let has = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] as string;
    if (ch === "\\" && i + 1 < line.length) {
      cur += ch + line[i + 1];
      has = true;
      i++;
      continue;
    }
    if (ch === "#") break;
    if (ch === " " || ch === "\t") {
      if (has) out.push(cur);
      cur = "";
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

export function parseCodeowners(text: string): ParsedCodeowners {
  const rules: CodeownersRule[] = [];
  const notices: string[] = [];
  const note = (line: number, why: string): void => {
    if (notices.length < MAX_NOTICES) notices.push(`Zeile ${line}: ${why}`);
  };
  if (Buffer.byteLength(text, "utf8") > MAX_CODEOWNERS_BYTES) return { rules, notices: [`Datei größer als ${MAX_CODEOWNERS_BYTES / 1024} kB: ignoriert`] };
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const n = i + 1;
    const parts = tokens(lines[i] as string);
    if (parts.length === 0) continue;
    if (rules.length >= MAX_CODEOWNERS_RULES) {
      note(n, `mehr als ${MAX_CODEOWNERS_RULES} Regeln: der Rest wird ignoriert`);
      break;
    }
    const pattern = parts[0] as string;
    if (pattern.length > MAX_PATTERN) {
      note(n, "Muster zu lang");
      continue;
    }
    if (/^!|\[|\]/.test(pattern)) {
      note(n, "Negation und Zeichenklassen werden von CODEOWNERS nicht unterstützt");
      continue;
    }
    if (parts.length - 1 > MAX_OWNERS_PER_RULE) {
      note(n, "zu viele Besitzer");
      continue;
    }
    const owners: Codeowner[] = [];
    let bad: string | undefined;
    for (const token of parts.slice(1)) {
      const owner = parseOwner(token);
      if (!owner) {
        bad = token.slice(0, 40);
        break;
      }
      owners.push(owner);
    }
    if (bad !== undefined) {
      note(n, `ungültiger Besitzer „${bad}“`);
      continue;
    }
    rules.push({ pattern, owners, line: n });
  }
  return { rules, notices };
}

const REGEX_CACHE = new Map<string, RegExp | null>();

/** Übersetzt ein Muster in einen regulären Ausdruck über den vollen Pfad (ohne führenden `/`) */
function toRegex(pattern: string): { re: RegExp; dirOnly: boolean } | undefined {
  let p = pattern;
  let dirOnly = false;
  if (p.endsWith("/") && !p.endsWith("\\/")) {
    dirOnly = true;
    p = p.slice(0, -1);
  }
  let anchored = false;
  if (p.startsWith("/")) {
    anchored = true;
    p = p.slice(1);
  } else if (p.includes("/")) {
    anchored = true;
  }
  if (p === "") return undefined;
  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i] as string;
    if (ch === "\\") {
      const next = p[i + 1];
      if (next === undefined) return undefined;
      re += next.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
      i++;
    } else if (ch === "*") {
      let j = i;
      while (p[j + 1] === "*") j++;
      const double = j > i;
      const atStart = i === 0 || p[i - 1] === "/";
      const atEnd = j + 1 === p.length || p[j + 1] === "/";
      if (double && atStart && atEnd) {
        if (j + 1 === p.length) re += ".*"; // `a/**`: alles darin
        else {
          re += "(?:.*/)?"; // `**/` bzw. `/**/`: null oder mehr Verzeichnisse
          j++; // das folgende `/` gehört dazu
        }
      } else {
        re += double ? "[^/]*" : "[^/]*"; // `**` außerhalb einer Verzeichnisgrenze wie `*`
      }
      i = j;
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\/]/g, "\\$&");
    }
  }
  return { re: new RegExp(anchored ? `^${re}$` : `^(?:.*/)?${re}$`), dirOnly };
}

/** Trifft das Muster den Pfad (oder ein Verzeichnis darüber)? */
export function matchesPattern(pattern: string, path: string): boolean {
  const normalized = normalizePath(path);
  if (normalized === "" || normalized.length > MAX_PATH) return false;
  let entry = REGEX_CACHE.get(pattern);
  let dirOnly = false;
  if (entry === undefined) {
    const built = toRegex(pattern);
    entry = built ? built.re : null;
    if (REGEX_CACHE.size > 10_000) REGEX_CACHE.clear();
    REGEX_CACHE.set(pattern, entry);
  }
  if (entry === null) return false;
  dirOnly = pattern.endsWith("/") && !pattern.endsWith("\\/");
  const segments = normalized.split("/");
  // Verzeichnisse über der Datei, dann (außer bei Verzeichnismustern) die Datei selbst
  // Wie bei GitHub (`docs/*` trifft `docs/a.md`, aber nicht `docs/sub/a.md`): endet das Muster auf `/*`, zählt nur der volle Pfad.
  const first = pattern.endsWith("/*") && !pattern.endsWith("\\/*") ? segments.length : 1;
  const last = dirOnly ? segments.length - 1 : segments.length;
  for (let n = first; n <= last; n++) if (entry.test(segments.slice(0, n).join("/"))) return true;
  return false;
}

export function normalizePath(path: string): string {
  return path.replace(/^(?:\.?\/)+/, "").replace(/\/+$/, "");
}

export interface OwnersMatch {
  /** Die gewinnende Regel; `undefined`, wenn keine passt */
  rule?: CodeownersRule;
  owners: Codeowner[];
}

/** Die letzte passende Regel gewinnt (auch eine ohne Besitzer: dann ist niemand zuständig) */
export function ownersOf(rules: readonly CodeownersRule[], path: string): OwnersMatch {
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i] as CodeownersRule;
    if (matchesPattern(rule.pattern, path)) return { rule, owners: rule.owners };
  }
  return { owners: [] };
}

export interface OwnedArea {
  /** Das Muster der gewinnenden Regel */
  area: string;
  files: string[];
  owners: Codeowner[];
}

/** Dateien nach Bereich (Muster der gewinnenden Regel) gruppieren; Dateien ohne Regel oder ohne Besitzer erscheinen nicht */
export function ownersOfFiles(rules: readonly CodeownersRule[], files: readonly string[]): OwnedArea[] {
  const areas = new Map<string, OwnedArea>();
  for (const file of files) {
    const { rule, owners } = ownersOf(rules, file);
    if (!rule || owners.length === 0) continue;
    const existing = areas.get(rule.pattern);
    if (existing) existing.files.push(file);
    else areas.set(rule.pattern, { area: rule.pattern, files: [file], owners });
  }
  return [...areas.values()];
}

/** Kurzfassung für Prompts: `Muster → Besitzer`, höchstens `maxRules` Zeilen und `maxChars` Zeichen */
export function summarizeRules(rules: readonly CodeownersRule[], maxRules = 100, maxChars = 6000): string {
  const lines: string[] = [];
  let size = 0;
  for (const rule of rules.slice(0, maxRules)) {
    const line = `${rule.pattern} -> ${rule.owners.length === 0 ? "(nobody)" : rule.owners.map((o) => (o.kind === "email" ? o.ref : `@${o.ref}`)).join(" ")}`;
    if (size + line.length + 1 > maxChars) break;
    lines.push(line);
    size += line.length + 1;
  }
  if (lines.length < rules.length) lines.push(`... and ${rules.length - lines.length} more rules`);
  return lines.join("\n");
}
