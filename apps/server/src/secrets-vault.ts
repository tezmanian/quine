import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";

/**
 * Tresor für Geheimnisse (Entscheidung 0037, Abschnitt 3): `<dataDir>/secrets.json`, jeder Wert einzeln mit AES-256-GCM verschlüsselt
 * (zufällige IV, Auth-Tag; Geltungsbereich und Name sind zusätzlich authentifiziert, ein Wert lässt sich also nicht unter anderem Namen einschieben).
 * Schlüssel: `QUINE_SECRETS_KEY` (32 Byte als 64 Hex-Zeichen oder Base64). Geltung je Projekt; `global` nur für globale Vorlagen.
 *
 * Werte verlassen den Tresor nur über `resolve` (für die Abgabe an den Worker, je Lauf). Es gibt kein Lesen über die API; Fehlermeldungen,
 * Logs und Metadaten enthalten nie Werte oder den Schlüssel.
 */

export const GLOBAL_SCOPE = "global";
export const SECRET_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,60}$/;
export const MAX_SECRET_LENGTH = 8192;
const SCOPE_PATTERN = /^(?:global|[A-Za-z0-9_-]{1,100})$/;

export type VaultErrorCode = "no_key" | "bad_key" | "decrypt_failed" | "invalid" | "not_found" | "corrupt";

/** Fehler des Tresors; die Meldung enthält nie einen Wert oder den Schlüssel */
export class VaultError extends Error {
  constructor(
    readonly code: VaultErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "VaultError";
  }
}

/** Metadaten eines Geheimnisses (nie der Wert) */
export interface SecretMeta {
  scope: string;
  name: string;
  updatedBy: string;
  updatedAt: string;
}

const entrySchema = z.object({
  scope: z.string().regex(SCOPE_PATTERN),
  name: z.string().regex(SECRET_NAME_PATTERN),
  iv: z.string(),
  tag: z.string(),
  data: z.string(),
  updatedBy: z.string().max(200),
  updatedAt: z.string().max(40),
});
const fileSchema = z.object({ version: z.literal(1), secrets: z.array(entrySchema) });
type Entry = z.infer<typeof entrySchema>;

/** Prüft den Schlüssel (64 Hex-Zeichen oder Base64 von 32 Byte); die Fehlermeldung nennt den Wert nie. */
export function parseKey(raw: string | undefined): Buffer | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const text = raw.trim();
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(text)) key = Buffer.from(text, "hex");
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) key = Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  else throw new VaultError("bad_key", "QUINE_SECRETS_KEY ist ungültig: erwartet 32 Byte als 64 Hex-Zeichen oder als Base64");
  if (key.length !== 32) throw new VaultError("bad_key", "QUINE_SECRETS_KEY ist ungültig: erwartet 32 Byte als 64 Hex-Zeichen oder als Base64");
  return key;
}

const aad = (scope: string, name: string): Buffer => Buffer.from(`quine-secret:v1:${scope}:${name}`, "utf8");

export class SecretsVault {
  private readonly key: Buffer | undefined;
  private readonly file: string;
  private chain: Promise<unknown> = Promise.resolve();

  /** Ein ungültiger Schlüssel gilt wie ein fehlender (mit Warnung ohne Wert), damit der Server trotzdem startet */
  constructor(private readonly deps: { dataDir: string; key: string | undefined; log: Logger; now?: () => Date }) {
    this.file = join(deps.dataDir, "secrets.json");
    let key: Buffer | undefined;
    try {
      key = parseKey(deps.key);
    } catch (error) {
      deps.log.warn("QUINE_SECRETS_KEY ist ungültig; der Tresor ist nicht benutzbar", { message: error instanceof Error ? error.message : "ungültig" });
    }
    this.key = key;
  }

  /** Ist ein gültiger Schlüssel gesetzt? Ohne ihn lassen sich keine Geheimnisse anlegen oder abgeben. */
  available(): boolean {
    return this.key !== undefined;
  }

  private requireKey(): Buffer {
    if (this.key === undefined) throw new VaultError("no_key", "Kein gültiger QUINE_SECRETS_KEY gesetzt: Geheimnisse lassen sich nicht anlegen (Schlüssel in deploy/.env eintragen und neu starten)");
    return this.key;
  }

  private async read(): Promise<Entry[]> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new VaultError("corrupt", "secrets.json konnte nicht gelesen werden");
    }
    try {
      return fileSchema.parse(JSON.parse(text)).secrets;
    } catch {
      // Nie überschreiben: eine beschädigte Datei bleibt für die Wiederherstellung liegen
      throw new VaultError("corrupt", "secrets.json ist beschädigt");
    }
  }

  private async write(entries: Entry[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ version: 1, secrets: entries }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, this.file);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private static check(scope: string, name: string): void {
    if (!SCOPE_PATTERN.test(scope)) throw new VaultError("invalid", "Ungültiger Geltungsbereich");
    if (!SECRET_NAME_PATTERN.test(name)) throw new VaultError("invalid", "Name: 1 bis 60 Zeichen aus A-Z, a-z, 0-9, _, . und -");
  }

  /** Setzt oder ersetzt ein Geheimnis. Der Wert wird nie zurückgegeben. */
  async set(scope: string, name: string, value: string, by: string): Promise<SecretMeta> {
    SecretsVault.check(scope, name);
    const key = this.requireKey();
    if (value === "" || value.length > MAX_SECRET_LENGTH || /[\r\n\0]/.test(value)) throw new VaultError("invalid", `Wert: 1 bis ${MAX_SECRET_LENGTH} Zeichen, einzeilig`);
    return this.serialize(async () => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      cipher.setAAD(aad(scope, name));
      const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      const entry: Entry = { scope, name, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64"), updatedBy: by, updatedAt: (this.deps.now?.() ?? new Date()).toISOString() };
      const entries = (await this.read()).filter((e) => !(e.scope === scope && e.name === name));
      entries.push(entry);
      await this.write(entries);
      return meta(entry);
    });
  }

  async delete(scope: string, name: string): Promise<void> {
    SecretsVault.check(scope, name);
    await this.serialize(async () => {
      const entries = await this.read();
      const next = entries.filter((e) => !(e.scope === scope && e.name === name));
      if (next.length === entries.length) throw new VaultError("not_found", "Geheimnis nicht gefunden");
      await this.write(next);
    });
  }

  /** Metadaten (kein Schlüssel nötig); `scope` fehlt = alle */
  async list(scope?: string): Promise<SecretMeta[]> {
    const entries = await this.read();
    return entries.filter((e) => scope === undefined || e.scope === scope).map(meta).sort((a, b) => (a.scope + a.name < b.scope + b.name ? -1 : 1));
  }

  async has(scope: string, name: string): Promise<boolean> {
    return (await this.read()).some((e) => e.scope === scope && e.name === name);
  }

  /**
   * Entschlüsselt die genannten Geheimnisse eines Geltungsbereichs, nur für die Abgabe an den Worker.
   * Falscher Schlüssel, Manipulation oder fehlender Eintrag ⇒ `VaultError` ohne Werte.
   */
  async resolve(scope: string, names: readonly string[]): Promise<Record<string, string>> {
    if (names.length === 0) return {};
    const key = this.requireKey();
    const entries = await this.read();
    const out: Record<string, string> = {};
    for (const name of new Set(names)) {
      const e = entries.find((x) => x.scope === scope && x.name === name);
      if (e === undefined) throw new VaultError("not_found", `Geheimnis ${name} nicht gefunden`);
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(e.iv, "base64"));
        decipher.setAAD(aad(scope, name));
        decipher.setAuthTag(Buffer.from(e.tag, "base64"));
        out[name] = Buffer.concat([decipher.update(Buffer.from(e.data, "base64")), decipher.final()]).toString("utf8");
      } catch {
        throw new VaultError("decrypt_failed", `Geheimnis ${name} lässt sich nicht entschlüsseln (falscher QUINE_SECRETS_KEY oder beschädigte Datei)`);
      }
    }
    return out;
  }
}

function meta(e: Entry): SecretMeta {
  return { scope: e.scope, name: e.name, updatedBy: e.updatedBy, updatedAt: e.updatedAt };
}
