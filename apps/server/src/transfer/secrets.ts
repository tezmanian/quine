import type { Logger } from "@quine/plugin-sdk";

/**
 * Prüfung auf bekannte Secrets für den Export (Entscheidung 0024, Secret-Schutz). Die Formen und die Mindestlänge sind
 * dieselben wie im Worker (`apps/worker/src/push.ts` `secretsOf`, `apps/worker/src/secrets.ts`; #37/#66). Der Server darf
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
 * Alle Formen je Secret. Werte unter `MIN_SECRET_LENGTH` Zeichen werden ignoriert und je Name einmal als Warnung geloggt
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
    const forms = new Set(secretsOf({ [name]: value }).filter((v) => v.length >= MIN_SECRET_LENGTH));
    for (const form of [...forms]) forms.add(JSON.stringify(form).slice(1, -1));
    if (forms.size > 0) out.push({ name, values: [...forms] });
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
