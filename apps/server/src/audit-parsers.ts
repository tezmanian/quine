import { createHash } from "node:crypto";
import { z } from "zod";

/**
 * Gemeinsames Parser-Modul für Audit-Ausgaben (Entscheidung 0047, Baustein B): `npm-audit` (npm ab Version 7 und das ältere Format von
 * npm 6 und pnpm), `composer-audit` und `osv` (OSV-Scanner). Alle Parser liefern dieselbe Form je Befund (`Finding`).
 *
 * - Ausgabe, die ein Parser nicht lesen kann (kaputtes JSON, falsches Format, Fehlerbericht des Werkzeugs, Eintrag in falscher Form), ist ein
 *   **Fehler** (`ok: false` mit festem Grund), nie „0 Befunde“. Ein Exit-Code ≠ 0 ist Sache des Aufrufers: Die Werkzeuge melden Befunde so.
 * - Der Text der Ausgabe ist fremd: Je Feld gibt es ein Längenlimit, je Ausgabe ein Gesamtlimit (`MAX_FINDINGS`, Rest mit Hinweis gekürzt),
 *   Steuerzeichen, Links und spitze Klammern sind entfernt. Der Text gelangt nie in einen Prompt.
 * - Unbekannter Schweregrad gilt als `moderate` (mit Vermerk am Befund), eine fehlende Advisory-ID wird aus Paket und Titel gebildet (stabil).
 * - Die Scorecard (Baustein D) nutzt dieselben Parser.
 */

export const AUDIT_FORMATS = ["composer-audit", "npm-audit", "osv"] as const;
export type AuditFormat = (typeof AUDIT_FORMATS)[number];

export const SEVERITIES = ["low", "moderate", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];
export const severityRank = (s: Severity): number => SEVERITIES.indexOf(s);

export interface Finding {
  package: string;
  /** Betroffene Version (installiert, wenn das Werkzeug sie nennt, sonst der betroffene Bereich) */
  version: string;
  severity: Severity;
  advisoryId: string;
  fixedVersion?: string;
  path?: string;
  /** Titel der Meldung (fremder Text, entschärft und gekürzt) */
  title?: string;
  /** Vermerk des Parsers (z. B. unbekannter Schweregrad) */
  note?: string;
}

export type ParseResult = { ok: true; findings: Finding[]; dropped: number } | { ok: false; reason: string };

/** Obergrenze der Befunde je Ausgabe; der Rest wird mit Zahl in `dropped` gemeldet */
export const MAX_FINDINGS = 500;
export const MAX_PACKAGE = 214;
export const MAX_VERSION = 120;
export const MAX_ADVISORY_ID = 80;
export const MAX_TITLE_FIELD = 200;
export const MAX_PATH = 300;
const ELLIPSIS = "…";

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const LINK = /\b(?:https?|ftp|file|ssh|git):\/\/\S*|\bwww\.\S+/gi;

/**
 * Fremden Text für ein Feld entschärfen: Steuerzeichen (auch unsichtbare), Links, spitze Klammern und Backticks entfernt, einzeilig, gekürzt
 * (mit Auslassungszeichen). Der Wert bleibt sonst unverändert, damit Paketnamen (`@scope/name`) und IDs stabil bleiben.
 */
export function cleanField(value: string, max: number): string {
  const text = value.replace(CONTROL, " ").replace(LINK, "[Link entfernt]").replace(/[<>`]/g, "'").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}${ELLIPSIS}`;
}

const VERSION_RANGE = /^[\w\s.,|<>=!^~*+:@/()-]*$/;

/** Versionen und Bereiche (`>=1.0,<1.2`) dürfen `<` und `>` behalten, solange sonst nur Zeichen von Versionsangaben vorkommen; sonst wie `cleanField` */
export function cleanVersion(value: string, max: number): string {
  const text = value.replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  if (!VERSION_RANGE.test(text)) return cleanField(value, max);
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}${ELLIPSIS}`;
}

const shortHash = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

/** Stabile ID für Meldungen ohne Advisory-ID: gleiche Eingabe, gleiche ID */
export const syntheticAdvisoryId = (pkg: string, title: string): string => `NOID-${shortHash(`${pkg}\n${title}`)}`;

function severityOf(raw: unknown): { severity: Severity; note?: string } {
  const text = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (text === "low" || text === "info" || text === "none") return { severity: "low" };
  if (text === "moderate" || text === "medium") return { severity: "moderate" };
  if (text === "high") return { severity: "high" };
  if (text === "critical") return { severity: "critical" };
  return { severity: "moderate", note: "Schweregrad unbekannt, als moderate gewertet" };
}

/** CVSS-Grundwert (0–10) nach den Stufen von CVSS 3 */
function severityFromScore(score: number): Severity | undefined {
  if (!Number.isFinite(score) || score < 0 || score > 10) return undefined;
  if (score < 4) return "low";
  if (score < 7) return "moderate";
  if (score < 9) return "high";
  return "critical";
}

interface Draft {
  package: unknown;
  version?: unknown;
  severity: { severity: Severity; note?: string };
  advisoryId?: unknown;
  title?: unknown;
  fixedVersion?: unknown;
  path?: unknown;
}

const asText = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v : undefined);

function finish(drafts: readonly Draft[]): ParseResult {
  const byKey = new Map<string, Finding>();
  for (const d of drafts) {
    const pkg = cleanField(asText(d.package) ?? "", MAX_PACKAGE);
    if (pkg === "") return { ok: false, reason: "Ein Befund ohne Paketnamen ist nicht lesbar" };
    const title = cleanField(asText(d.title) ?? "", MAX_TITLE_FIELD);
    const rawId = cleanField(asText(d.advisoryId) ?? "", MAX_ADVISORY_ID);
    const advisoryId = rawId !== "" ? rawId : syntheticAdvisoryId(pkg, title);
    const key = `${advisoryId}\u0000${pkg}`;
    const fixed = cleanVersion(asText(d.fixedVersion) ?? "", MAX_VERSION);
    // pnpm trennt Pfadglieder mit " > " (spitze Klammern sind sonst entfernt)
    const path = cleanField((asText(d.path) ?? "").replaceAll(" > ", " → "), MAX_PATH);
    const finding: Finding = {
      package: pkg,
      version: cleanVersion(asText(d.version) ?? "", MAX_VERSION),
      severity: d.severity.severity,
      advisoryId,
      ...(fixed !== "" ? { fixedVersion: fixed } : {}),
      ...(path !== "" ? { path } : {}),
      ...(title !== "" ? { title } : {}),
      ...(d.severity.note !== undefined ? { note: d.severity.note } : {}),
    };
    const known = byKey.get(key);
    if (!known) {
      byKey.set(key, finding);
    } else if (severityRank(finding.severity) > severityRank(known.severity)) {
      // dieselbe Meldung mehrfach (mehrere Pfade, Quellen): der höhere Schweregrad gilt, sonst bleibt der erste Eintrag
      byKey.set(key, { ...known, severity: finding.severity, ...(finding.note !== undefined ? { note: finding.note } : {}) });
    }
  }
  const all = [...byKey.values()];
  return { ok: true, findings: all.slice(0, MAX_FINDINGS), dropped: Math.max(0, all.length - MAX_FINDINGS) };
}

// ---- Gemeinsame Bausteine ---------------------------------------------------------------------------------------------

const text = z.string().nullish();
const bad = (reason: string): ParseResult => ({ ok: false, reason });

function readJson(output: string): { ok: true; value: unknown } | { ok: false; reason: string } {
  const trimmed = output.trim();
  if (trimmed === "") return { ok: false, reason: "Die Ausgabe ist leer" };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false, reason: "Die Ausgabe ist kein gültiges JSON" };
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

// ---- npm-audit ---------------------------------------------------------------------------------------------------------

const npmVia = z.union([
  z.string(),
  z
    .object({ source: z.union([z.number(), z.string()]).nullish(), name: text, title: text, url: text, severity: text, range: text })
    .passthrough(),
]);
const npmVulnerability = z
  .object({
    name: text,
    severity: text,
    via: z.array(npmVia),
    range: text,
    nodes: z.array(z.string()).nullish(),
    fixAvailable: z.union([z.boolean(), z.object({ name: text, version: text }).passthrough()]).nullish(),
  })
  .passthrough();
const npmLegacyAdvisory = z
  .object({
    id: z.union([z.number(), z.string()]).nullish(),
    module_name: text,
    severity: text,
    title: text,
    github_advisory_id: text,
    cves: z.array(z.string()).nullish(),
    patched_versions: text,
    vulnerable_versions: text,
    findings: z.array(z.object({ version: text, paths: z.array(z.string()).nullish() }).passthrough()).nullish(),
  })
  .passthrough();

const ghsaOf = (url: string | null | undefined): string | undefined => /\/advisories\/(GHSA(?:-[a-z0-9]{4}){3})\b/i.exec(url ?? "")?.[1];

function parseNpm(value: unknown): ParseResult {
  if (!isRecord(value)) return bad("Kein npm-audit-Bericht");
  const drafts: Draft[] = [];
  const vulnerabilities = value["vulnerabilities"];
  const advisories = value["advisories"];
  if (isRecord(vulnerabilities)) {
    for (const [name, entry] of Object.entries(vulnerabilities)) {
      const v = npmVulnerability.safeParse(entry);
      if (!v.success) return bad("Ein Eintrag des npm-audit-Berichts ist nicht lesbar");
      const fix = v.data.fixAvailable;
      for (const via of v.data.via) {
        if (typeof via === "string") continue; // Verweis auf ein anderes betroffenes Paket: dessen eigener Eintrag trägt die Meldung
        const pkg = via.name ?? v.data.name ?? name;
        drafts.push({
          package: pkg,
          version: v.data.range ?? via.range,
          severity: severityOf(via.severity ?? v.data.severity),
          advisoryId: ghsaOf(via.url) ?? (via.source !== undefined && via.source !== null ? `NPM-${via.source}` : undefined),
          title: via.title,
          fixedVersion: typeof fix === "object" && fix !== null && (fix.name ?? pkg) === pkg ? fix.version : undefined,
          path: v.data.nodes?.[0],
        });
      }
    }
    return finish(drafts);
  }
  if (isRecord(advisories)) {
    // Älteres Format (npm 6, pnpm): ein Eintrag je Meldung mit den betroffenen Versionen und Pfaden
    for (const entry of Object.values(advisories)) {
      const a = npmLegacyAdvisory.safeParse(entry);
      if (!a.success) return bad("Ein Eintrag des npm-audit-Berichts ist nicht lesbar");
      const versions = [...new Set((a.data.findings ?? []).map((f) => f.version).filter((x): x is string => typeof x === "string"))];
      const patched = a.data.patched_versions;
      drafts.push({
        package: a.data.module_name,
        version: versions.length > 0 ? versions.join(", ") : a.data.vulnerable_versions,
        severity: severityOf(a.data.severity),
        advisoryId: a.data.github_advisory_id ?? a.data.cves?.[0] ?? (a.data.id !== undefined && a.data.id !== null ? `NPM-${a.data.id}` : undefined),
        title: a.data.title,
        fixedVersion: patched !== undefined && patched !== null && patched.trim() !== "<0.0.0" ? patched : undefined,
        path: a.data.findings?.[0]?.paths?.[0],
      });
    }
    return finish(drafts);
  }
  if (value["error"] !== undefined) return bad("Das Werkzeug hat einen Fehler statt eines Berichts gemeldet");
  return bad("Kein npm-audit-Bericht");
}

// ---- composer-audit -------------------------------------------------------------------------------------------------------

const composerAdvisory = z
  .object({
    advisoryId: text,
    packageName: text,
    affectedVersions: text,
    title: text,
    cve: text,
    severity: text,
    sources: z.array(z.object({ name: text, remoteId: text }).passthrough()).nullish(),
  })
  .passthrough();

function parseComposer(value: unknown): ParseResult {
  if (!isRecord(value) || !("advisories" in value)) return bad("Kein composer-audit-Bericht");
  const advisories = value["advisories"];
  // PHP schreibt eine leere Liste als `[]`, eine gefüllte als Objekt je Paket
  const groups: [string, unknown][] = Array.isArray(advisories) ? (advisories.length === 0 ? [] : [["", advisories]]) : isRecord(advisories) ? Object.entries(advisories) : [];
  if (!Array.isArray(advisories) && !isRecord(advisories)) return bad("Kein composer-audit-Bericht");
  const drafts: Draft[] = [];
  for (const [name, list] of groups) {
    // Auch die Liste selbst darf ein Objekt mit Zahlen als Schlüssel sein (PHP-Array ohne lückenlose Schlüssel)
    const items = Array.isArray(list) ? list : isRecord(list) ? Object.values(list) : undefined;
    if (!items) return bad("Ein Eintrag des composer-audit-Berichts ist nicht lesbar");
    for (const entry of items) {
      const a = composerAdvisory.safeParse(entry);
      if (!a.success) return bad("Ein Eintrag des composer-audit-Berichts ist nicht lesbar");
      const ghsa = a.data.sources?.map((s) => s.remoteId).find((id) => typeof id === "string" && /^GHSA-/i.test(id));
      drafts.push({
        package: a.data.packageName ?? (name === "" ? undefined : name),
        version: a.data.affectedVersions,
        severity: severityOf(a.data.severity),
        advisoryId: ghsa ?? a.data.cve ?? a.data.advisoryId,
        title: a.data.title,
      });
    }
  }
  return finish(drafts);
}

// ---- osv ------------------------------------------------------------------------------------------------------------------

const osvVulnerability = z
  .object({
    id: z.string(),
    aliases: z.array(z.string()).nullish(),
    summary: text,
    details: text,
    database_specific: z.object({ severity: text }).passthrough().nullish(),
    affected: z
      .array(
        z
          .object({
            package: z.object({ name: text }).passthrough().nullish(),
            ranges: z.array(z.object({ events: z.array(z.record(z.unknown())).nullish() }).passthrough()).nullish(),
          })
          .passthrough(),
      )
      .nullish(),
  })
  .passthrough();
const osvPackage = z
  .object({
    package: z.object({ name: text, version: text, ecosystem: text }).passthrough(),
    vulnerabilities: z.array(osvVulnerability).nullish(),
    groups: z.array(z.object({ ids: z.array(z.string()).nullish(), max_severity: z.union([z.string(), z.number()]).nullish() }).passthrough()).nullish(),
  })
  .passthrough();
const osvResult = z.object({ source: z.object({ path: text }).passthrough().nullish(), packages: z.array(osvPackage).nullish() }).passthrough();

function parseOsv(value: unknown): ParseResult {
  if (!isRecord(value) || !("results" in value)) return bad("Kein osv-Bericht");
  const results = value["results"];
  if (results === null) return finish([]);
  if (!Array.isArray(results)) return bad("Kein osv-Bericht");
  const drafts: Draft[] = [];
  for (const entry of results) {
    const r = osvResult.safeParse(entry);
    if (!r.success) return bad("Ein Eintrag des osv-Berichts ist nicht lesbar");
    for (const p of r.data.packages ?? []) {
      for (const v of p.vulnerabilities ?? []) {
        const ids = [v.id, ...(v.aliases ?? [])];
        const group = p.groups?.find((g) => g.ids?.some((id) => ids.includes(id)));
        let severity = severityOf(v.database_specific?.severity);
        const maxSeverity = group?.max_severity;
        if (severity.note !== undefined && maxSeverity !== undefined && maxSeverity !== null && (typeof maxSeverity === "number" || maxSeverity.trim() !== "")) {
          const score = Number(maxSeverity);
          const derived = Number.isFinite(score) ? severityFromScore(score) : undefined;
          if (derived !== undefined) severity = { severity: derived };
        }
        let fixed: string | undefined;
        for (const affected of v.affected ?? []) {
          if (affected.package?.name !== undefined && affected.package.name !== null && affected.package.name.toLowerCase() !== (p.package.name ?? "").toLowerCase()) continue;
          for (const range of affected.ranges ?? []) {
            for (const event of range.events ?? []) if (fixed === undefined && typeof event["fixed"] === "string") fixed = event["fixed"];
          }
        }
        drafts.push({
          package: p.package.name,
          version: p.package.version,
          severity,
          advisoryId: v.id,
          title: v.summary ?? v.details?.split("\n")[0],
          fixedVersion: fixed,
          path: r.data.source?.path,
        });
      }
    }
  }
  return finish(drafts);
}

// ---- Einstieg --------------------------------------------------------------------------------------------------------------

/** Ein Parser je Format; fehlt einer, übersetzt der Typ nicht (`Record` über alle Formate) */
export const PARSERS: Readonly<Record<AuditFormat, (value: unknown) => ParseResult>> = {
  "composer-audit": parseComposer,
  "npm-audit": parseNpm,
  osv: parseOsv,
};

/** Liest die ungekürzte Ausgabe des Werkzeugs im gewählten Format. Nie „0 Befunde“ aus unlesbarer Ausgabe. */
export function parseAudit(format: AuditFormat, output: string): ParseResult {
  const parser = PARSERS[format];
  if (!parser) return bad("Unbekanntes Format");
  const json = readJson(output);
  if (!json.ok) return json;
  return parser(json.value);
}

export function countBySeverity(findings: readonly Pick<Finding, "severity">[]): Record<Severity, number> {
  const out: Record<Severity, number> = { low: 0, moderate: 0, high: 0, critical: 0 };
  for (const f of findings) out[f.severity]++;
  return out;
}
