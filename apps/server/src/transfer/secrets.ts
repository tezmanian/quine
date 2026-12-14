import type { Logger } from "@quine/plugin-sdk";

/**
 * Prüfung auf bekannte Secrets für den Export (Entscheidung 0024, Secret-Schutz). Die Formen und die Mindestlänge sind
 * dieselben wie im Worker (`apps/worker/src/push.ts` `secretsOf`, `apps/worker/src/secrets.ts`, dort auch `jsonStringValuesOf` für Einzelwerte aus JSON-Secrets; #37/#66/#408). Der Server darf
 * Worker-Code nicht importieren, deshalb ist die kleine Funktion hier gespiegelt; `test/export-secrets.test.ts` bindet beide
 * Fassungen aneinander (gleiche Ergebnisse), damit sie nicht auseinanderlaufen.
 */

/** Ein bekanntes Secret: Name (nie der Wert) und der Wert, wie er in der Umgebung steht. */
export interface KnownSecret {
  name: string;
  value: string;
}

/** Ein Secret mit allen Formen, in denen es auftauchen kann. */
export interface NamedSecret {
  name: string;
  values: string[];
}

/** Kürzere Werte werden nicht geprüft: Sie würden harmlose Dateien blockieren. */
export const MIN_SECRET_LENGTH = 8;

/** Einzelwerte aus JSON-Secrets gelten erst ab dieser Länge (wie im Worker, #408). */
export const MIN_JSON_VALUE_LENGTH = 16;
const MAX_JSON_DEPTH = 16;
const MAX_JSON_VALUES = 200;

/**
 * Ist `raw` ein JSON-Objekt (kein Array, kein Skalar), alle Zeichenketten ab `MIN_JSON_VALUE_LENGTH` Zeichen (auch verschachtelt, in Arrays;
 * Schlüssel zählen nicht), ohne Duplikate, höchstens 200, Tiefe höchstens 16. Sonst leer. Wirft nie. Spiegel von `jsonStringValuesOf` im Worker.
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

/** Werte für die Maskierung von Server-Texten: der Rohwert und, bei einem JSON-Objekt, dessen Einzelwerte. */
export function maskingValuesOf(raw: string): string[] {
  return [raw, ...jsonStringValuesOf(raw)];
}

/** Alles, was aus einem Wert stammt (Wert, letztes Wort, Base64-Inhalt, Teil nach dem Doppelpunkt); längste zuerst. Wie im Worker. */
export function secretsOf(env: Readonly<Record<string, string>>): string[] {
  const secrets = new Set<string>();
  for (const value of Object.values(env)) {
    if (value.length < 4) continue;
    secrets.add(value);
    const tail = value.split(/\s+/).at(-1) ?? "";
    if (tail.length >= 4) {
      secrets.add(tail);
      const decoded = Buffer.from(tail, "base64").toString("utf8");
      if (/^[\x20-\x7e]+$/.test(decoded) && decoded.includes(":")) {
        secrets.add(decoded);
        const token = decoded.slice(decoded.indexOf(":") + 1);
        if (token.length >= 4) secrets.add(token);
      }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length);
}

/**
 * Base64 des Werts allein in 3 Ausrichtungen (Versatz 0, 1, 2 Byte), jeweils auch als base64url. Wie im Worker (`encodingsOf`).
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
 * Kodierungen eines Werts wie im Worker (#66): Wert, Hex (klein/groß), URL-Kodierung (`encodeURIComponent` und vollständig `%XX`,
 * klein/groß), Base64 in 3 Ausrichtungen (auch base64url), JSON-Escape. Formen unter `MIN_SECRET_LENGTH` und Duplikate entfallen.
 */
export function encodingsOf(value: string): string[] {
  if (value === "") return [];
  const bytes = Buffer.from(value, "utf8");
  const hex = bytes.toString("hex");
  const percent = [...bytes].map((b) => `%${b.toString(16).padStart(2, "0")}`).join("");
  const forms = [value, hex, hex.toUpperCase(), encodeURIComponent(value), percent, percent.toUpperCase(), ...base64Forms(bytes), JSON.stringify(value).slice(1, -1)];
  return [...new Set(forms)].filter((f) => f.length >= MIN_SECRET_LENGTH);
}

/**
 * Alle Formen je Secret (wie im Worker, #66). Werte unter `MIN_SECRET_LENGTH` Zeichen werden ignoriert und je Name einmal als Warnung geloggt
 * (ohne Wert). Zusätzlich zum Worker: die in JSON maskierte Form (`"` und `\` mit Rückstrich), weil die Datei JSON ist.
 */
export function buildNamedSecrets(known: readonly KnownSecret[], log?: Pick<Logger, "warn">): NamedSecret[] {
  const out: NamedSecret[] = [];
  const warned = new Set<string>();
  for (const { name, value } of known) {
    if (value === "") continue;
    if (value.length < MIN_SECRET_LENGTH) {
      if (!warned.has(name)) {
        warned.add(name);
        log?.warn("Ein Secret ist kürzer als 8 Zeichen und wird bei der Prüfung des Exports nicht berücksichtigt", { secret: name });
      }
      continue;
    }
    // Wie `formsOf` im Worker: je Grundform aus `secretsOf` alle Kodierungen, dazu die Einzelwerte eines JSON-Objekts; längste zuerst.
    const base = new Set<string>();
    for (const form of secretsOf({ [name]: value })) if (form.length >= MIN_SECRET_LENGTH) for (const e of encodingsOf(form)) base.add(e);
    for (const single of jsonStringValuesOf(value)) {
      for (const form of secretsOf({ [name]: single })) if (form.length >= MIN_SECRET_LENGTH) for (const e of encodingsOf(form)) base.add(e);
    }
    const values = [...base].sort((a, b) => b.length - a.length);
    // Zusätzlich zum Worker: jede Form so, wie sie maskiert in einem JSON-Text steht (die Exportdatei ist JSON).
    for (const form of [...values]) {
      const escaped = JSON.stringify(form).slice(1, -1);
      if (!base.has(escaped)) {
        base.add(escaped);
        values.push(escaped);
      }
    }
    if (values.length > 0) out.push({ name, values });
  }
  return out;
}

/**
 * Sucht Secrets in einem Strom von Blöcken. Ein Fenster aus den letzten Bytes des vorigen Blocks fängt Treffer über
 * Blockgrenzen. Merkt sich nur Namen, nie Werte.
 */
export class SecretScan {
  private readonly forms: { name: string; value: Buffer }[];
  private readonly overlap: number;
  private tail: Buffer = Buffer.alloc(0);
  private readonly found = new Set<string>();

  constructor(secrets: readonly NamedSecret[]) {
    this.forms = secrets.flatMap((s) => s.values.map((v) => ({ name: s.name, value: Buffer.from(v, "utf8") })));
    this.overlap = Math.max(0, ...this.forms.map((f) => f.value.length - 1));
  }

  feed(chunk: Buffer | string): void {
    if (this.forms.length === 0) return;
    const data = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const window = this.tail.length === 0 ? data : Buffer.concat([this.tail, data]);
    for (const form of this.forms) if (!this.found.has(form.name) && window.includes(form.value)) this.found.add(form.name);
    this.tail = this.overlap === 0 ? Buffer.alloc(0) : Buffer.from(window.subarray(Math.max(0, window.length - this.overlap)));
  }

  /** Namen der gefundenen Secrets. */
  names(): string[] {
    return [...this.found];
  }
}
