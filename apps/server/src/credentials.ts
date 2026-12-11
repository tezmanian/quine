import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { AuthStore, CredentialCheck, Logger, StorageProvider, User, UserRole } from "@quine/plugin-sdk";
import type { Role } from "./roles.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";

/**
 * Passwörter im Server (Entscheidung 0023): scrypt aus `node:crypto`, ausschließlich asynchron, höchstens 2 Läufe gleichzeitig
 * (je Lauf ca. 128 MiB). Hashes und Passwörter erscheinen nie in Logs, Ereignissen, Fehlermeldungen oder API-Antworten.
 */
export const LOCAL_PROVIDER = "local";
export const DEFAULT_PARAMS = { ln: 17, r: 8, p: 1 } as const;
const SALT_BYTES = 16;
const KEY_BYTES = 32;
export const MIN_PASSWORD = 12;
export const MAX_PASSWORD = 256;
export const ONE_TIME_LENGTH = 20;
export const MAX_CONCURRENT = 2;
/** Höchstens so viele Prüfungen warten; weitere werden sofort abgewiesen (Schutz vor Überlast durch viele Anmeldungen). */
export const MAX_QUEUE = 50;
export const MAX_WAIT_MS = 30_000;
const MAX_LOGIN = 64;
/** Obergrenzen für Parameter aus einem gespeicherten Hash (ein beschädigter Eintrag darf nicht den Speicher sprengen). */
const LIMITS = { ln: 20, r: 16, p: 4 };
/** Ohne verwechselbare Zeichen (0/O, 1/l/I). */
const ALPHABET = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export type ScryptFn = (password: string, salt: Buffer, keylen: number, options: ScryptOptions) => Promise<Buffer>;

const defaultScrypt: ScryptFn = (password, salt, keylen, options) =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, options, (error, key) => (error ? reject(error) : resolve(key)));
  });

interface Params {
  ln: number;
  r: number;
  p: number;
}

/** Fester Hash mit den Standard-Parametern für unbekannte Logins: kein Passwort passt, die Rechenzeit ist dieselbe. */
const DUMMY_HASH = `$scrypt$ln=${DEFAULT_PARAMS.ln},r=${DEFAULT_PARAMS.r},p=${DEFAULT_PARAMS.p}$${Buffer.alloc(SALT_BYTES, 7).toString("base64").replace(/=+$/, "")}$${Buffer.alloc(KEY_BYTES, 9).toString("base64").replace(/=+$/, "")}`;

const HASH_RE = /^\$scrypt\$ln=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/;

export function parseHash(hash: string): { params: Params; salt: Buffer; key: Buffer } | undefined {
  const m = HASH_RE.exec(hash);
  if (!m) return undefined;
  const params = { ln: Number(m[1]), r: Number(m[2]), p: Number(m[3]) };
  if (params.ln < 1 || params.ln > LIMITS.ln || params.r < 1 || params.r > LIMITS.r || params.p < 1 || params.p > LIMITS.p) return undefined;
  return { params, salt: Buffer.from(m[4] as string, "base64"), key: Buffer.from(m[5] as string, "base64") };
}

const b64 = (buf: Buffer): string => buf.toString("base64").replace(/=+$/, "");
const sameParams = (a: Params, b: Params): boolean => a.ln === b.ln && a.r === b.r && a.p === b.p;
const busy = (): ApiError => new ApiError(503, "busy", "Die Anmeldung ist gerade überlastet. Bitte gleich noch einmal versuchen.");

/** Begrenzt gleichzeitige Läufe; weitere warten in einer Schlange mit Obergrenze und Zeitlimit. */
class Gate {
  private active = 0;
  private readonly waiting: { start: () => void }[] = [];

  constructor(
    private readonly limit: number,
    private readonly maxQueue: number,
    private readonly maxWaitMs: number,
  ) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  private acquire(): Promise<void> {
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    if (this.waiting.length >= this.maxQueue) return Promise.reject(busy());
    return new Promise<void>((resolve, reject) => {
      const entry = {
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(entry);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(busy());
      }, this.maxWaitMs);
      timer.unref();
      this.waiting.push(entry);
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next.start(); // der Platz geht direkt weiter
    else this.active--;
  }
}

export interface CredentialDeps {
  storage: StorageProvider;
  now: () => Date;
  log?: Logger;
  /** Sitzungen sind beendet: der Server schließt die WebSockets dazu */
  onSessionEnded?: (end: { sessionId: string } | { userId: string }) => void;
  /** Nur für Tests: eigene scrypt-Funktion (z. B. mit Zähler) */
  scrypt?: ScryptFn;
  params?: Params;
  maxQueue?: number;
  maxWaitMs?: number;
}

export interface NewUser {
  login: string;
  displayName?: string;
  role: Role;
}

export function validatePassword(password: unknown): string {
  if (typeof password !== "string") throw new ApiError(400, "invalid_password", "Das Passwort fehlt.");
  const length = Array.from(password).length;
  if (length < MIN_PASSWORD || length > MAX_PASSWORD) {
    throw new ApiError(400, "invalid_password", `Das Passwort muss ${MIN_PASSWORD} bis ${MAX_PASSWORD} Zeichen lang sein.`);
  }
  return password;
}

export function normalizeLogin(login: string): string {
  return login.trim().toLowerCase();
}

function validateLogin(raw: string): string {
  const login = normalizeLogin(raw);
  if (!/^[a-z0-9][a-z0-9._@-]*$/.test(login) || login.length > MAX_LOGIN) {
    throw new ApiError(400, "invalid_login", `Der Login darf nur Buchstaben, Ziffern und . _ @ - enthalten (höchstens ${MAX_LOGIN} Zeichen).`);
  }
  return login;
}

/** Zufälliges Einmalpasswort (20 Zeichen) ohne Verzerrung durch die Restwert-Bildung. */
export function generateOneTimePassword(): string {
  const limit = 256 - (256 % ALPHABET.length);
  let out = "";
  while (out.length < ONE_TIME_LENGTH) {
    for (const byte of randomBytes(ONE_TIME_LENGTH * 2)) {
      if (byte < limit && out.length < ONE_TIME_LENGTH) out += ALPHABET.charAt(byte % ALPHABET.length);
    }
  }
  return out;
}

export class CredentialService implements CredentialCheck {
  private readonly gate: Gate;
  private readonly run: ScryptFn;
  private readonly params: Params;

  constructor(private readonly deps: CredentialDeps) {
    this.run = deps.scrypt ?? defaultScrypt;
    this.params = deps.params ?? { ...DEFAULT_PARAMS };
    this.gate = new Gate(MAX_CONCURRENT, deps.maxQueue ?? MAX_QUEUE, deps.maxWaitMs ?? MAX_WAIT_MS);
  }

  private get store(): AuthStore {
    const auth = this.deps.storage.auth;
    if (!auth) throw new Error("Das Storage-Plugin hat keine auth-Unterstützung");
    return auth;
  }

  private derive(password: string, salt: Buffer, params: Params): Promise<Buffer> {
    const N = 2 ** params.ln;
    // Etwa doppelter Bedarf (128 * N * r), damit scrypt die Grenze nie knapp reißt.
    const maxmem = 256 * N * params.r + 1024 * 1024;
    return this.gate.run(() => this.run(password, salt, KEY_BYTES, { N, r: params.r, p: params.p, maxmem }));
  }

  /** Hash im Format `$scrypt$ln=17,r=8,p=1$<salt>$<hash>`. */
  async hash(password: string): Promise<string> {
    const salt = randomBytes(SALT_BYTES);
    const key = await this.derive(password, salt, this.params);
    return `$scrypt$ln=${this.params.ln},r=${this.params.r},p=${this.params.p}$${b64(salt)}$${b64(key)}`;
  }

  /** Vergleicht in konstanter Zeit. Ein unlesbarer Hash gilt als falsch (nach einem Lauf gegen den Dummy-Hash). */
  private async matches(password: string, hash: string): Promise<{ ok: boolean; params?: Params }> {
    const parsed = parseHash(hash) ?? parseHash(DUMMY_HASH);
    if (!parsed) return { ok: false };
    const key = await this.derive(password, parsed.salt, parsed.params);
    const ok = key.length === parsed.key.length && timingSafeEqual(key, parsed.key) && parseHash(hash) !== undefined;
    return { ok, params: parsed.params };
  }

  /** Prüft Login und Passwort. Unbekannt und falsch sind nicht zu unterscheiden (gleiche Rechenarbeit, gleiche Antwort). */
  async verify(login: string, password: string): Promise<{ subject: string; login: string; name?: string; mustChange: boolean } | undefined> {
    const key = typeof login === "string" ? normalizeLogin(login).slice(0, 200) : "";
    const given = typeof password === "string" && Array.from(password).length <= MAX_PASSWORD ? password : "";
    const credential = key === "" ? undefined : await this.store.findCredentialByLogin(key);
    const result = await this.matches(given, credential?.hash ?? DUMMY_HASH);
    if (!credential || !result.ok || given === "") return undefined;
    if (result.params && !sameParams(result.params, this.params)) await this.rehash(credential.id, given);
    const user = await this.store.users.get(credential.id);
    return { subject: credential.id, login: credential.login, ...(user ? { name: user.displayName } : {}), mustChange: credential.mustChange };
  }

  /** Neu hashen nach erfolgreichem Login, wenn sich die Standard-Parameter geändert haben; ein Fehler hier bricht den Login nicht ab. */
  private async rehash(id: string, password: string): Promise<void> {
    try {
      const hash = await this.hash(password);
      await this.store.credentials.update(id, { hash, updatedAt: this.deps.now().toISOString() });
    } catch (error) {
      this.deps.log?.warn("Passwort-Hash konnte nicht erneuert werden", { reason: error instanceof Error ? error.constructor.name : "Fehler" });
    }
  }

  async mustChange(userId: string): Promise<boolean> {
    return (await this.store.credentials.get(userId))?.mustChange === true;
  }

  /** Legt Benutzer, Identität (Anbieter `local`) und Passwort an; liefert das Einmalpasswort. 409 bei vergebenem Login. */
  async createUser(input: NewUser): Promise<{ user: User; oneTimePassword: string }> {
    const login = validateLogin(input.login);
    const displayName = input.displayName?.trim() || login;
    const oneTimePassword = generateOneTimePassword();
    const hash = await this.hash(oneTimePassword);
    const stamp = this.deps.now().toISOString();
    const user = await this.insertUser({ login, displayName, role: input.role }, hash, stamp);
    return { user, oneTimePassword };
  }

  private async insertUser(input: Required<NewUser>, hash: string, stamp: string): Promise<User> {
    try {
      return await this.deps.storage.transaction(async (tx) => {
        const store = tx.auth as AuthStore;
        if (await store.findCredentialByLogin(input.login)) throw taken();
        const user = await store.users.insert({
          id: uuidv7(),
          displayName: input.displayName,
          role: input.role as UserRole, // `maintainer` ist nur ein Server-Typ (inbox/2026-12-11-rollen-sdk.md)
          disabled: false,
          createdAt: stamp,
        });
        await store.identities.insert({ id: uuidv7(), provider: LOCAL_PROVIDER, subject: user.id, userId: user.id, login: input.login });
        await store.credentials.insert({ id: user.id, login: input.login, hash, mustChange: true, updatedAt: stamp });
        return user;
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof Error && /UNIQUE/i.test(error.message)) throw taken();
      throw error;
    }
  }

  /**
   * Erster Admin über die Web-UI (Aussperr-Schutz): nur solange es **keinen** Benutzer gibt; Prüfung und Anlage in einer
   * Transaktion (zwei gleichzeitige Aufrufe ergeben genau einen Admin, der andere bekommt 409). Eigenes Passwort, kein Einmalpasswort.
   * Login und Passwort werden hier nie geloggt.
   */
  async createFirstAdmin(rawLogin: string, password: string): Promise<{ id: string; login: string }> {
    const login = validateLogin(rawLogin);
    validatePassword(password);
    const hash = await this.hash(password);
    const stamp = this.deps.now().toISOString();
    try {
      return await this.deps.storage.transaction(async (tx) => {
        const store = tx.auth as AuthStore;
        if ((await store.users.list({}, { limit: 1 })).length > 0) {
          throw new ApiError(409, "users_exist", "Es gibt schon Benutzer: Ein erster Admin lässt sich nicht mehr so anlegen.");
        }
        const user = await store.users.insert({ id: uuidv7(), displayName: login, role: "admin", disabled: false, createdAt: stamp });
        await store.identities.insert({ id: uuidv7(), provider: LOCAL_PROVIDER, subject: user.id, userId: user.id, login });
        await store.credentials.insert({ id: user.id, login, hash, mustChange: false, updatedAt: stamp });
        return { id: user.id, login };
      });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (error instanceof Error && /UNIQUE/i.test(error.message)) throw taken();
      throw error;
    }
  }

  /** Admin setzt zurück: neues Einmalpasswort, `mustChange`, alle Sitzungen des Benutzers weg (in einer Transaktion mit dem Hash). */
  async resetPassword(userId: string): Promise<{ oneTimePassword: string }> {
    const oneTimePassword = generateOneTimePassword();
    const hash = await this.hash(oneTimePassword);
    await this.replaceHash(userId, hash, true, undefined);
    return { oneTimePassword };
  }

  /** Eigenes Passwort ändern: das alte muss stimmen; danach bleiben nur die eigene Sitzung (`keepSessionId`) und das neue Passwort. */
  async changePassword(userId: string, oldPassword: string, newPassword: string, keepSessionId: string | undefined): Promise<void> {
    const credential = await this.store.credentials.get(userId);
    if (!credential) throw new ApiError(404, "no_local_account", "Dieses Konto hat kein lokales Passwort.");
    const given = typeof oldPassword === "string" && Array.from(oldPassword).length <= MAX_PASSWORD ? oldPassword : "";
    const result = await this.matches(given, credential.hash);
    if (!result.ok || given === "") throw new ApiError(400, "wrong_password", "Das bisherige Passwort stimmt nicht.");
    validatePassword(newPassword);
    if (newPassword === oldPassword) throw new ApiError(400, "invalid_password", "Das neue Passwort muss sich vom bisherigen unterscheiden.");
    const hash = await this.hash(newPassword);
    await this.replaceHash(userId, hash, false, keepSessionId);
  }

  /** Setzt Hash und `mustChange` und löscht die Sitzungen (alle bzw. alle außer `keepSessionId`) in einer Transaktion. */
  private async replaceHash(userId: string, hash: string, mustChange: boolean, keepSessionId: string | undefined): Promise<void> {
    const ended: string[] = [];
    await this.deps.storage.transaction(async (tx) => {
      const store = tx.auth as AuthStore;
      if (!(await store.users.get(userId))) throw notFound("Benutzer", userId);
      if (!(await store.credentials.get(userId))) throw new ApiError(409, "no_local_account", "Dieses Konto hat kein lokales Passwort.");
      await store.credentials.update(userId, { hash, mustChange, updatedAt: this.deps.now().toISOString() });
      for (const session of await store.sessions.list({ userId })) {
        if (session.id === keepSessionId) continue;
        await store.deleteSession(session.id);
        ended.push(session.id);
      }
    });
    if (keepSessionId === undefined) this.deps.onSessionEnded?.({ userId });
    else for (const id of ended) this.deps.onSessionEnded?.({ sessionId: id });
  }

  /**
   * Bootstrap-Admin (Entscheidung 0023): legt den Benutzer an, wenn es noch keinen Benutzer gibt; hat er beim Start noch
   * `mustChange`, bekommt er jedes Mal ein neues Einmalpasswort (das alte wird ungültig). Gibt das Passwort zurück oder `undefined`.
   */
  async bootstrap(rawLogin: string): Promise<{ login: string; oneTimePassword: string } | undefined> {
    const login = validateLogin(rawLogin);
    const existing = await this.store.findCredentialByLogin(login);
    if (existing) {
      if (!existing.mustChange) return undefined;
      return { login, ...(await this.resetPassword(existing.id)) };
    }
    if ((await this.store.users.list({}, { limit: 1 })).length > 0) {
      this.deps.log?.info("QUINE_BOOTSTRAP_ADMIN: Es gibt schon Benutzer, der Admin wird nicht angelegt", { login });
      return undefined;
    }
    try {
      const { oneTimePassword } = await this.createUser({ login, role: "admin" });
      return { login, oneTimePassword };
    } catch (error) {
      if (error instanceof ApiError && error.code === "login_taken") return undefined; // ein anderer Start war schneller
      throw error;
    }
  }
}

const taken = (): ApiError => new ApiError(409, "login_taken", "Dieser Login ist schon vergeben.");
