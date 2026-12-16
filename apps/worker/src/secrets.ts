import type { Logger } from "@quine/plugin-sdk";
import { secretsOf } from "./push.js";

/** Ein bekanntes Secret des Workers: Name (nie der Wert) und alle Formen, in denen es auftauchen kann. */
export interface NamedSecret {
  name: string;
  values: string[];
}

/** Kürzere Werte werden nicht geprüft: Sie würden harmlose Dateien blockieren. */
export const MIN_SECRET_LENGTH = 8;

/**
 * Base64 des Werts allein, wie es mitten in einer Datei stehen kann: 3 Ausrichtungen (Versatz 0, 1, 2 Byte). Beim Versatz
 * hängen die ersten Zeichen vom davor stehenden Byte ab (werden abgeschnitten), das letzte unvollständige Zeichen vom folgenden
 * (wird weggelassen); Auffüllzeichen entfallen. Jeweils auch als base64url.
 */
function base64Forms(bytes: Buffer): string[] {
  const out: string[] = [];
  for (const offset of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(offset), bytes]).toString("base64").replace(/=+$/, "");
    const dropEnd = (offset + bytes.length) % 3 === 0 ? 0 : 1;
    const dropStart = offset === 0 ? 0 : offset + 1;
    const form = encoded.slice(dropStart, encoded.length - dropEnd);
    out.push(form, form.replace(/\+/g, "-").replace(/\//g, "_"));
  }
  return out;
}

/**
 * Formen eines Werts, nach denen die Prüfung sucht: der Wert selbst, Hex (klein und groß), URL-Kodierung (`encodeURIComponent`
 * und vollständig als `%XX`, klein und groß), Base64 des Werts allein in 3 Ausrichtungen (auch base64url) und JSON-Escape
 * (ohne Anführungszeichen). Formen unter `MIN_SECRET_LENGTH` Zeichen und Duplikate entfallen. Zerstückelte Werte sind bewusst nicht dabei.
 */
export function encodingsOf(value: string): string[] {
  if (value === "") return [];
  const bytes = Buffer.from(value, "utf8");
  const hex = bytes.toString("hex");
  const percent = [...bytes].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
  const forms = [
    value,
    hex,
    hex.toUpperCase(),
    encodeURIComponent(value),
    percent,
    percent.toUpperCase(),
    ...base64Forms(bytes),
    JSON.stringify(value).slice(1, -1),
  ];
  return [...new Set(forms)].filter((f) => f.length >= MIN_SECRET_LENGTH);
}

/** Umgebungsvariablen von `gitAuth`, die nur Konfiguration sind (Anzahl, Schlüssel), nicht das Geheimnis. */
const GIT_CONFIG_STRUCTURE = /^GIT_CONFIG_(COUNT|KEY_\d+)$/;

/** Einzelwerte aus JSON-Secrets gelten erst ab dieser Länge (kürzere würden harmlose Dateien blockieren). */
export const MIN_JSON_VALUE_LENGTH = 16;
/** Grenzen der Ableitung: Verschachtelungstiefe und Anzahl der Einzelwerte je Secret. */
const MAX_JSON_DEPTH = 16;
const MAX_JSON_VALUES = 200;

/**
 * Ist `raw` ein JSON-Objekt (kein Array, kein Skalar), alle Zeichenketten ab `MIN_JSON_VALUE_LENGTH` Zeichen (auch verschachtelt, in Arrays;
 * Schlüssel zählen nicht), ohne Duplikate, höchstens `MAX_JSON_VALUES`, Tiefe höchstens `MAX_JSON_DEPTH`. Sonst leer. Wirft nie, loggt nichts.
 */
export function jsonStringValuesOf(raw: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const out = new Set<string>();
  const walk = (node: unknown, depth: number): void => {
    if (out.size >= MAX_JSON_VALUES || depth > MAX_JSON_DEPTH) return;
    if (typeof node === "string") {
      if (node.length >= MIN_JSON_VALUE_LENGTH) out.add(node);
    } else if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
    } else if (node !== null && typeof node === "object") {
      for (const item of Object.values(node)) walk(item, depth + 1);
    }
  };
  walk(parsed, 0);
  return [...out];
}

/**
 * Alle Formen eines Werts, in denen er in Dateien auftauchen kann: je Form aus `secretsOf` (Wert, letztes Wort, Base64-Inhalt,
 * Teil nach dem Doppelpunkt) die Kodierungen aus `encodingsOf`. Nur Formen ab `MIN_SECRET_LENGTH` Zeichen.
 */
export function formsOf(name: string, raw: string): string[] {
  const forms = new Set<string>();
  for (const base of secretsOf({ [name]: raw })) {
    if (base.length < MIN_SECRET_LENGTH) continue;
    for (const form of encodingsOf(base)) forms.add(form);
  }
  // Ist der Rohwert ein JSON-Objekt, gelten auch dessen Einzelwerte (zusätzlich, ersetzt nichts); Name bleibt der des Secrets.
  for (const value of jsonStringValuesOf(raw)) {
    for (const base of secretsOf({ [name]: value })) {
      if (base.length < MIN_SECRET_LENGTH) continue;
      for (const form of encodingsOf(base)) forms.add(form);
    }
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

export interface BuildKnownSecretsInput {
  /** Namen aus `permissions.secrets` der geladenen Plugins */
  secretNames: readonly string[];
  /** Liest den Wert eines Secrets (dieselbe Quelle wie die Plugins); `undefined` = nicht gesetzt */
  source: (name: string) => string | undefined | Promise<string | undefined>;
  workerToken?: string | undefined;
  /** Umgebung aus `ScmProvider.gitAuth` */
  auth?: Readonly<Record<string, string>>;
  log?: Pick<Logger, "warn">;
}

/**
 * Alle Secret-Werte, die der Worker kennt (Entscheidung 0011/0019): Git-Zugangsdaten, Secrets der geladenen Plugins, Worker-Token.
 * Je Secret die Formen aus `secretsOf` (Wert, letztes Wort, Base64-Inhalt, Teil nach dem Doppelpunkt). Werte unter
 * `MIN_SECRET_LENGTH` Zeichen werden ignoriert und je Name einmal als Warnung geloggt (ohne Wert). Fehlende Secrets entfallen.
 */
export async function buildKnownSecrets(input: BuildKnownSecretsInput): Promise<NamedSecret[]> {
  const out: NamedSecret[] = [];
  const warned = new Set<string>();
  const add = (name: string, raw: string | undefined): void => {
    if (raw === undefined || raw === "") return;
    if (raw.length < MIN_SECRET_LENGTH) {
      if (!warned.has(name)) {
        warned.add(name);
        input.log?.warn("Ein Secret ist kürzer als 8 Zeichen und wird bei der Prüfung von Commit, Push und Patch nicht berücksichtigt", { secret: name });
      }
      return;
    }
    const values = formsOf(name, raw);
    if (values.length > 0) out.push({ name, values });
  };
  for (const [name, value] of Object.entries(input.auth ?? {})) {
    if (!GIT_CONFIG_STRUCTURE.test(name)) add(name, value);
  }
  for (const name of new Set(input.secretNames)) add(name, await input.source(name));
  add("QUINE_WORKER_TOKEN", input.workerToken);
  return out;
}

/** Die Zugangsdaten eines Jobs (`gitAuth`) als benannte Secrets; Namen = Namen der Umgebungsvariablen. Ohne Warnung. */
export function authSecrets(auth: Readonly<Record<string, string>>): NamedSecret[] {
  const out: NamedSecret[] = [];
  for (const [name, raw] of Object.entries(auth)) {
    if (GIT_CONFIG_STRUCTURE.test(name) || raw.length < MIN_SECRET_LENGTH) continue;
    const values = formsOf(name, raw);
    if (values.length > 0) out.push({ name, values });
  }
  return out;
}

/** Fasst mehrere Listen zusammen (z. B. statische Secrets des Workers und die Zugangsdaten eines Jobs). */
export const mergeSecrets = (...lists: readonly (readonly NamedSecret[])[]): NamedSecret[] => lists.flatMap((l) => [...l]);

/** Einstellung `secrets.patterns`: `off` = keine Muster, `warn` = nur Hinweis, `block` = kein Push (Standard) */
export type SecretPatternMode = "off" | "warn" | "block";
export const DEFAULT_PATTERN_MODE: SecretPatternMode = "block";
/** Ungültige Werte gelten als `block` (fail closed). */
export const parsePatternMode = (value: unknown): SecretPatternMode => (value === "off" || value === "warn" || value === "block" ? value : DEFAULT_PATTERN_MODE);

/** Typisches Muster eines Secrets ohne bekannten Wert. Der Name erscheint in Meldungen, nie der Fund. */
export interface SecretPattern {
  name: string;
  /** Auf den Bytes als `latin1` (jedes Byte ein Zeichen); Mindestlängen und enge Zeichensätze gegen Fehlalarme */
  regex: RegExp;
}

const githubToken = (prefix: string): SecretPattern => ({ name: `GitHub-Token (${prefix}_)`, regex: new RegExp(`(?<![A-Za-z0-9_])${prefix}_[A-Za-z0-9]{36,}`) });

export const SECRET_PATTERNS: readonly SecretPattern[] = [
  ...["ghp", "gho", "ghu", "ghs", "ghr"].map(githubToken),
  { name: "GitHub-Token (github_pat_)", regex: /(?<![A-Za-z0-9_])github_pat_[A-Za-z0-9_]{36,}/ },
  { name: "Anthropic-Schlüssel (sk-ant-)", regex: /(?<![A-Za-z0-9_-])sk-ant-[A-Za-z0-9_-]{32,}/ },
  { name: "AWS-Zugangsschlüssel (AKIA)", regex: /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/ },
  { name: "AWS-Zugangsschlüssel (ASIA)", regex: /(?<![A-Za-z0-9])ASIA[0-9A-Z]{16}(?![A-Za-z0-9])/ },
  // Kopfzeile plus Schlüsseltext (mindestens 40 Base64-Zeichen in den nächsten 200 Zeichen): bloße Erwähnungen in Texten lösen nichts aus.
  { name: "Privater Schlüssel (PRIVATE KEY)", regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |ENCRYPTED |PGP )?PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,200}?[A-Za-z0-9+/]{40,}/ },
];

export interface ScanResult {
  /** Name des ersten bekannten Secrets, dessen Wert (in einer Form) vorkommt */
  known?: string;
  /** Namen der gefundenen Muster (leer bei `off`) */
  patterns: string[];
}

/** Fenster beim Mustersuchen (große Diffs nicht als eine Zeichenkette) und Überlappung, damit kein Fund an der Grenze verloren geht */
const WINDOW = 8 * 1024 * 1024;
const OVERLAP = 1024;

/**
 * Prüft Daten auf bekannte Secrets (alle Formen) und, außer bei `off`, auf typische Muster. Gibt nur Namen zurück, nie Werte.
 * Was aus einem Mustertreffer folgt (`warn` oder `block`), entscheidet der Aufrufer.
 */
export function scanForSecrets(data: Buffer | string, known: readonly NamedSecret[], mode: SecretPatternMode = DEFAULT_PATTERN_MODE): ScanResult {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const result: ScanResult = { patterns: [] };
  outer: for (const secret of known) {
    for (const value of secret.values) {
      if (buffer.includes(value)) {
        result.known = secret.name;
        break outer;
      }
    }
  }
  if (mode === "off") return result;
  const found = new Set<string>();
  for (let start = 0; start < buffer.length; start += WINDOW) {
    const text = buffer.toString("latin1", start, Math.min(buffer.length, start + WINDOW + OVERLAP));
    for (const pattern of SECRET_PATTERNS) if (!found.has(pattern.name) && pattern.regex.test(text)) found.add(pattern.name);
  }
  result.patterns = [...found];
  return result;
}

/** Name des ersten Secrets, dessen Wert in `data` vorkommt (alle Formen); sonst `undefined`. Gibt nie einen Wert zurück. */
export function findSecret(data: Buffer | string, known: readonly NamedSecret[]): string | undefined {
  return scanForSecrets(data, known, "off").known;
}
