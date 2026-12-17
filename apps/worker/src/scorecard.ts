import { lstat, open, readdir, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { join, sep } from "node:path";
import { couldMatchInside, matchGlob, parseArtifactGlobs } from "./artifacts.js";
import type { ChecksRun } from "./checks.js";

/**
 * Qualitäts-Scorecard (Standard aus): Nach dem Bau misst der Worker in der Sandbox Rohwerte und meldet sie dem Server
 * (`POST /worker/jobs/:id/scorecard`). Der Server bewertet und vergleicht mit main; der Worker schreibt nie in die Datenbank.
 * Die Messung ist nur Messung: Ein Fehler oder eine Zeitgrenze macht die Prüfung `error` (rot), nie den Lauf rot.
 * Befehle laufen nur in der Sandbox (wie `checks.command`), ohne Zugangsdaten. Der Klon stammt vom Agent und ist nicht
 * vertrauenswürdig: Berichte werden ohne Symlinks, mit Größengrenze und nur unterhalb des Klons gelesen.
 */

export const CHECK_IDS = ["coverage", "lint", "bundle", "audit", "docs"] as const;
export type CheckId = (typeof CHECK_IDS)[number];

export interface Measure {
  id: CheckId;
  /** `ok` = gemessen, `error` = Befehl fehlgeschlagen oder Zeitgrenze, `skipped` = nicht messbar (kein Bericht, kein Befehl, kein Netz) */
  state: "ok" | "error" | "skipped";
  value?: number;
  items?: string[];
  /** Nur `docs`: geänderte Dateien der öffentlichen Oberfläche (API-Routen, Einstellungen, Plugin-SDK, MCP-Tools) */
  surface?: string[];
  detail?: string;
  /** Nur `audit`: Format der Einstellung `quality.audit.format`; der Server liest damit `output` */
  format?: AuditFormat;
  /** Nur `audit`: Rohausgabe (stdout) des Befehls; nicht ausgewertet, der Server parst (Entscheidung 0047). Der Aufrufer schwärzt sie. */
  output?: string;
  /** Nur `audit`: Exit-Code des Befehls (≠ 0 ist bei gefundenen Befunden normal) */
  code?: number;
  /** Nur `audit`: Die Ausgabe ist unvollständig (zu lang, Anfang abgeschnitten) und darf keine Befundliste sein */
  truncated?: boolean;
}

export const AUDIT_FORMATS = ["composer-audit", "npm-audit", "osv"] as const;
export type AuditFormat = (typeof AUDIT_FORMATS)[number];

export interface QualitySettings {
  enabled: boolean;
  lintCommand: string;
  bundleCommand: string;
  bundleGlobs: string[];
  bundleError?: string;
  auditCommand: string;
  auditFormat: AuditFormat;
  timeoutMs: number;
}

export const DEFAULT_QUALITY: QualitySettings = { enabled: false, lintCommand: "", bundleCommand: "", bundleGlobs: [], auditCommand: "pnpm audit --prod --json", auditFormat: "npm-audit", timeoutMs: 10 * 60_000 };

const text = (v: unknown, fallback: string, max = 1000): string => (typeof v === "string" ? v.slice(0, max).trim() : fallback);

/** `quality.*` aus den Projektwerten lesen; ungültige Werte zählen als „nicht gesetzt“ (fail closed: die Muster werden leer) */
export function parseQuality(values: Record<string, unknown>): QualitySettings {
  const paths = parseArtifactGlobs(values["quality.bundle.paths"]);
  const minutes = values["quality.timeoutMinutes"];
  return {
    enabled: values["quality.scorecard"] === true,
    lintCommand: text(values["quality.lint.command"], DEFAULT_QUALITY.lintCommand),
    bundleCommand: text(values["quality.bundle.command"], DEFAULT_QUALITY.bundleCommand),
    bundleGlobs: paths.globs,
    ...(paths.error !== undefined ? { bundleError: paths.error.replace("artifacts.paths", "quality.bundle.paths") } : {}),
    auditCommand: values["quality.audit.command"] === undefined ? DEFAULT_QUALITY.auditCommand : text(values["quality.audit.command"], ""),
    auditFormat: AUDIT_FORMATS.find((f) => f === values["quality.audit.format"]) ?? DEFAULT_QUALITY.auditFormat,
    timeoutMs: typeof minutes === "number" && Number.isInteger(minutes) && minutes >= 1 && minutes <= 60 ? minutes * 60_000 : DEFAULT_QUALITY.timeoutMs,
  };
}

// ---- Parser ---------------------------------------------------------------------

export interface Ratio {
  covered: number;
  total: number;
}

/** `coverage-summary.json` (istanbul/vitest): `total.lines.{total,covered}` */
export function parseCoverageSummary(raw: string): Ratio | undefined {
  try {
    const lines = (JSON.parse(raw) as { total?: { lines?: { total?: unknown; covered?: unknown } } }).total?.lines;
    if (typeof lines?.total !== "number" || typeof lines.covered !== "number" || !(lines.total >= 0) || !(lines.covered >= 0)) return undefined;
    return { total: lines.total, covered: Math.min(lines.covered, lines.total) };
  } catch {
    return undefined;
  }
}

/** `lcov.info`: Summe über `LF` (Zeilen) und `LH` (getroffene Zeilen) */
export function parseLcov(raw: string): Ratio | undefined {
  let total = 0;
  let covered = 0;
  let seen = false;
  for (const line of raw.split(/\r?\n/)) {
    if (line.startsWith("LF:")) {
      total += Number.parseInt(line.slice(3), 10) || 0;
      seen = true;
    } else if (line.startsWith("LH:")) covered += Number.parseInt(line.slice(3), 10) || 0;
  }
  return seen ? { total, covered: Math.min(covered, total) } : undefined;
}

/** Zeilen mit „warning“ oder „error TS<n>“ zählen (Lint und Typprüfung) */
export function countWarnings(output: string): number {
  let n = 0;
  for (const line of output.split(/\r?\n/)) if (/\bwarning\b/i.test(line) || /\berror TS\d+/.test(line)) n++;
  return n;
}

/** Test-, Fixture- und e2e-Dateien sowie Format-/Lint-Konfiguration: ändern kein Verhalten */
export function isNonBehaviorFile(file: string): boolean {
  const name = file.slice(file.lastIndexOf("/") + 1);
  return (
    /(^|\/)(test|tests|__tests__|e2e|fixtures)\//.test(file) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(name) ||
    /^\.prettier(rc|ignore)/.test(name) ||
    /^prettier\.config\./.test(name) ||
    /^eslint\.config\./.test(name) ||
    /^\.eslint(rc|ignore)/.test(name) ||
    name === ".editorconfig"
  );
}

/** Dateien der öffentlichen Oberfläche: API-Routen (`app.ts`, `*-api.ts`), Einstellungen, MCP-Tools des Servers und das Plugin-SDK */
const SURFACE = [/^apps\/server\/src\/(app|settings)\.ts$/, /^apps\/server\/src\/[^/]*-api\.ts$/, /^apps\/server\/src\/mcp(-[^/]*\.ts$|\/)/, /^packages\/plugin-sdk\//];

/** Themendateien, auf die SPEC.md und ARCHITECTURE.md als Inhaltsverzeichnisse verweisen (z. B. bei Quine selbst) */
const DOCS_TOPIC = /^docs\/(spec|architecture)\/[^/]+\.md$/;

/**
 * `apps/<x>` und `packages/<x>` der geänderten Dateien (ohne Test-, Fixture- und Konfigurationsdateien); ob SPEC.md,
 * ARCHITECTURE.md oder eine ihrer Themendateien (`docs/spec/`, `docs/architecture/`) dabei ist; und welche Dateien der öffentlichen Oberfläche berührt sind
 */
export function docsFacts(files: readonly string[]): { packages: string[]; docsTouched: boolean; surface: string[] } {
  const packages = new Set<string>();
  const surface = new Set<string>();
  let docsTouched = false;
  for (const f of files) {
    if (f === "SPEC.md" || f === "ARCHITECTURE.md" || DOCS_TOPIC.test(f)) docsTouched = true;
    if (isNonBehaviorFile(f)) continue;
    const m = /^(apps|packages)\/([^/]+)\//.exec(f);
    if (m) packages.add(`${m[1]}/${m[2]}`);
    if (SURFACE.some((r) => r.test(f))) surface.add(f);
  }
  return { packages: [...packages].sort(), docsTouched, surface: [...surface].sort() };
}

// ---- Dateien im Klon ---------------------------------------------------------------

const SKIPPED_DIRS = new Set([".git", ".quine", "node_modules"]);
const MAX_VISITED = 200_000;
const MAX_FILES = 20_000;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;

/** Reguläre Dateien im Klon, die zu einem Muster passen (kein Symlink, nie `.git`/`.quine`/`node_modules`) */
export async function findFiles(dir: string, patterns: readonly string[]): Promise<{ path: string; size: number }[]> {
  const root = await realpath(dir);
  const split = patterns.map((g) => g.split("/"));
  const found: { path: string; size: number }[] = [];
  let visited = 0;
  const walk = async (rel: string[], depth: number): Promise<void> => {
    if (depth > 40 || visited > MAX_VISITED || found.length >= MAX_FILES) return;
    let entries;
    try {
      entries = await readdir(join(root, ...rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (++visited > MAX_VISITED) return;
      if (entry.isSymbolicLink()) continue;
      const next = [...rel, entry.name];
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        if (split.some((p) => couldMatchInside(p, next))) await walk(next, depth + 1);
      } else if (entry.isFile() && patterns.some((g) => matchGlob(g, next.join("/")))) {
        try {
          found.push({ path: next.join("/"), size: (await lstat(join(root, ...next))).size });
        } catch {
          /* verschwunden */
        }
      }
    }
  };
  await walk([], 0);
  return found.sort((a, b) => (a.path < b.path ? -1 : 1));
}

/** Liest eine Datei des Klons begrenzt und ohne Symlink-Folgen; `undefined` bei jedem Problem */
async function readReport(dir: string, rel: string): Promise<string | undefined> {
  try {
    const root = await realpath(dir);
    const abs = join(root, ...rel.split("/"));
    const parent = await realpath(join(abs, ".."));
    if (parent !== root && !parent.startsWith(root + sep)) return undefined;
    const st = await lstat(abs);
    if (!st.isFile() || st.size > MAX_REPORT_BYTES) return undefined;
    const handle = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      return await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

const COVERAGE_PATTERNS = ["coverage/coverage-summary.json", "coverage/lcov.info", "apps/*/coverage/coverage-summary.json", "apps/*/coverage/lcov.info", "packages/*/coverage/coverage-summary.json", "packages/*/coverage/lcov.info"];

// ---- Ablauf -------------------------------------------------------------------------

export interface ScorecardInput {
  settings: QualitySettings;
  /** Führt einen Shell-Befehl in der Sandbox aus (Zeitgrenze, Abbruch und Entschärfen macht der Aufrufer) */
  run: (command: string, timeoutMs: number) => Promise<ChecksRun>;
  /** Wurzel des Klons auf dem Host; ohne: keine Dateiprüfungen (Abdeckung, Bundle) */
  dir: string | undefined;
  /** Der Lauf wurde abgebrochen: es wird nicht weiter gemessen */
  cancelled?: () => boolean;
  /** Messung der Merge-Basis: nur Prüfungen, die ohne Bericht und Bau-Ergebnis des Kopfs auskommen (Lint, Audit, Bundle mit Befehl) */
  baseline?: boolean;
  /** Hinweis fürs Live-Log */
  say?: (text: string) => void;
}

const first = (t: string, max = 200): string => (t.split(/\r?\n/, 1)[0] ?? "").slice(0, max);
/** Nur stdout-Teil von `ChecksRun.tail` (vor der stderr-Marke) */
const stdoutOf = (tail: string): string => tail.split("\n--- stderr ---")[0] ?? "";

async function measureCoverage(input: ScorecardInput): Promise<Measure> {
  if (!input.dir) return { id: "coverage", state: "skipped", detail: "Kein Klon auf dem Host" };
  const files = await findFiles(input.dir, COVERAGE_PATTERNS);
  const byDir = new Map<string, { json?: string; lcov?: string }>();
  for (const f of files) {
    const i = f.path.lastIndexOf("/");
    const slot = byDir.get(f.path.slice(0, i)) ?? {};
    if (f.path.endsWith(".json")) slot.json = f.path;
    else slot.lcov = f.path;
    byDir.set(f.path.slice(0, i), slot);
  }
  let total = 0;
  let covered = 0;
  let any = false;
  for (const slot of byDir.values()) {
    let ratio: Ratio | undefined;
    if (slot.json) {
      const raw = await readReport(input.dir, slot.json);
      ratio = raw === undefined ? undefined : parseCoverageSummary(raw);
    }
    if (!ratio && slot.lcov) {
      const raw = await readReport(input.dir, slot.lcov);
      ratio = raw === undefined ? undefined : parseLcov(raw);
    }
    if (!ratio) continue;
    any = true;
    total += ratio.total;
    covered += ratio.covered;
  }
  if (!any) return { id: "coverage", state: "skipped", detail: "Kein Abdeckungsbericht gefunden" };
  if (total === 0) return { id: "coverage", state: "skipped", detail: "Der Bericht enthält keine Zeilen" };
  return { id: "coverage", state: "ok", value: Math.round((covered / total) * 10_000) / 100 };
}

async function runOne(input: ScorecardInput, command: string): Promise<{ run?: ChecksRun; failed?: Measure["state"]; detail?: string }> {
  try {
    const run = await input.run(command, input.settings.timeoutMs);
    if (run.aborted) return { failed: "skipped", detail: "Abgebrochen" };
    if (run.timedOut) return { failed: "error", detail: "Zeitgrenze erreicht" };
    return { run };
  } catch (error) {
    return { failed: "error", detail: `Nicht ausführbar: ${first(error instanceof Error ? error.message : String(error))}` };
  }
}

async function measureLint(input: ScorecardInput): Promise<Measure> {
  const { lintCommand } = input.settings;
  if (lintCommand === "") return { id: "lint", state: "skipped", detail: "Kein Befehl eingestellt" };
  const r = await runOne(input, lintCommand);
  if (!r.run) return { id: "lint", state: r.failed ?? "error", ...(r.detail ? { detail: r.detail } : {}) };
  // Auch bei Exit-Code ≠ 0 zählt die Ausgabe (Fehler und Warnungen); ohne jede Ausgabe und mit Fehlercode ist nichts messbar
  if (!r.run.ok && r.run.tail.trim() === "") return { id: "lint", state: "error", detail: `Code ${r.run.code} ohne Ausgabe` };
  return { id: "lint", state: "ok", value: countWarnings(r.run.tail) };
}

async function measureBundle(input: ScorecardInput): Promise<Measure> {
  const { bundleGlobs, bundleCommand, bundleError } = input.settings;
  if (bundleError) return { id: "bundle", state: "skipped", detail: bundleError };
  if (bundleGlobs.length === 0) return { id: "bundle", state: "skipped", detail: "Keine Dateien eingestellt" };
  // Basis ohne Bau-Befehl: die Dateien im Klon stammen vom Kopf, nicht von der Basis
  if (input.baseline && bundleCommand === "") return { id: "bundle", state: "skipped", detail: "Basis ohne Bau-Befehl nicht messbar" };
  if (!input.dir) return { id: "bundle", state: "skipped", detail: "Kein Klon auf dem Host" };
  if (bundleCommand !== "") {
    const r = await runOne(input, bundleCommand);
    if (!r.run) return { id: "bundle", state: r.failed ?? "error", ...(r.detail ? { detail: r.detail } : {}) };
    if (!r.run.ok) return { id: "bundle", state: "error", detail: `Der Bau-Befehl endete mit Code ${r.run.code}` };
  }
  const files = await findFiles(input.dir, bundleGlobs);
  if (files.length === 0) return { id: "bundle", state: "skipped", detail: "Keine Dateien gefunden" };
  return { id: "bundle", state: "ok", value: files.reduce((sum, f) => sum + f.size, 0), detail: `${files.length} Dateien` };
}

/** Obergrenze der Rohausgabe, die der Worker dem Server schickt (`ChecksRun.tail` hält höchstens 64 KiB) */
export const MAX_AUDIT_OUTPUT = 90_000;
/** Hinweis auf Bericht eines Audit-Werkzeugs im stdout (und damit kein reiner Netzfehler) */
const REPORT_KEYS = /"(?:advisories|vulnerabilities|results)"\s*:/;

/**
 * Führt den Audit-Befehl aus und meldet die **rohe** stdout-Ausgabe samt Format, Exit-Code und Hinweis „abgeschnitten“ dem Server; der Server
 * parst sie mit den gemeinsamen Parsern (Entscheidung 0047). Der Worker wertet nichts aus. Kein Netz zur Registry ohne Bericht in stdout:
 * nicht messbar, nicht rot.
 */
async function measureAudit(input: ScorecardInput): Promise<Measure> {
  const { auditCommand, auditFormat } = input.settings;
  if (auditCommand === "") return { id: "audit", state: "skipped", detail: "Kein Befehl eingestellt" };
  const r = await runOne(input, auditCommand);
  if (!r.run) return { id: "audit", state: r.failed ?? "error", ...(r.detail ? { detail: r.detail } : {}) };
  const out = stdoutOf(r.run.tail);
  if (r.run.registryUnreachable && !REPORT_KEYS.test(out)) return { id: "audit", state: "skipped", detail: "Registry nicht erreichbar" };
  const tooLong = out.length > MAX_AUDIT_OUTPUT;
  return {
    id: "audit",
    state: "ok",
    format: auditFormat,
    code: r.run.code,
    output: tooLong ? "" : out,
    ...(r.run.truncated === true || tooLong ? { truncated: true } : {}),
  };
}

async function measureDocs(input: ScorecardInput): Promise<Measure> {
  const r = await runOne(input, "git diff --name-only refs/remotes/origin/HEAD; git ls-files --others --exclude-standard");
  if (!r.run) return { id: "docs", state: "skipped", ...(r.detail ? { detail: r.detail } : {}) };
  const files = stdoutOf(r.run.tail).split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  if (files.length === 0 && !r.run.ok) return { id: "docs", state: "skipped", detail: "Die geänderten Dateien sind nicht lesbar" };
  const facts = docsFacts(files);
  return { id: "docs", state: "ok", value: facts.docsTouched ? 1 : 0, items: facts.packages, surface: facts.surface.slice(0, 500) };
}

/** Misst alle fünf Prüfungen nacheinander (jede mit eigener Zeitgrenze). Aus: nichts, kein Befehl wird gestartet. */
export async function runScorecard(input: ScorecardInput): Promise<Measure[]> {
  if (!input.settings.enabled) return [];
  const steps: [CheckId, (i: ScorecardInput) => Promise<Measure>][] = [["coverage", measureCoverage], ["lint", measureLint], ["bundle", measureBundle], ["audit", measureAudit], ["docs", measureDocs]];
  const out: Measure[] = [];
  for (const [id, step] of steps) {
    if (input.cancelled?.()) break;
    if (input.baseline && (id === "coverage" || id === "docs")) continue;
    let m: Measure;
    try {
      m = await step(input);
    } catch (error) {
      m = { id, state: "error", detail: `Fehler bei der Messung: ${first(error instanceof Error ? error.message : String(error))}` };
    }
    input.say?.(`${id}: ${m.state === "ok" ? `gemessen${m.value === undefined ? "" : ` (${m.value})`}` : m.state === "skipped" ? `übersprungen${m.detail ? ` (${m.detail})` : ""}` : `Fehler${m.detail ? ` (${m.detail})` : ""}`}`);
    out.push(m);
  }
  return out;
}
