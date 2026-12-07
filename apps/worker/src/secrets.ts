import type { Logger } from "@quine/plugin-sdk";
import { secretsOf } from "./push.js";

/** Ein bekanntes Secret des Workers: Name (nie der Wert) und alle Formen, in denen es auftauchen kann. */
export interface NamedSecret {
  name: string;
  values: string[];
}

/** Kürzere Werte werden nicht geprüft: Sie würden harmlose Dateien blockieren. */
export const MIN_SECRET_LENGTH = 8;

/** Umgebungsvariablen von `gitAuth`, die nur Konfiguration sind (Anzahl, Schlüssel), nicht das Geheimnis. */
const GIT_CONFIG_STRUCTURE = /^GIT_CONFIG_(COUNT|KEY_\d+)$/;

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
    const values = secretsOf({ [name]: raw }).filter((v) => v.length >= MIN_SECRET_LENGTH);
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
    const values = secretsOf({ [name]: raw }).filter((v) => v.length >= MIN_SECRET_LENGTH);
    if (values.length > 0) out.push({ name, values });
  }
  return out;
}

/** Fasst mehrere Listen zusammen (z. B. statische Secrets des Workers und die Zugangsdaten eines Jobs). */
export const mergeSecrets = (...lists: readonly (readonly NamedSecret[])[]): NamedSecret[] => lists.flatMap((l) => [...l]);

/** Name des ersten Secrets, dessen Wert in `data` vorkommt; sonst `undefined`. Gibt nie einen Wert zurück. */
export function findSecret(data: Buffer | string, known: readonly NamedSecret[]): string | undefined {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  for (const secret of known) {
    for (const value of secret.values) if (buffer.includes(value)) return secret.name;
  }
  return undefined;
}
