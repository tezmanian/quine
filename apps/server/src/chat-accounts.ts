import { createHash, randomInt } from "node:crypto";
import type { AuthStore, Id, Logger } from "@quine/plugin-sdk";
import type { Access } from "./access.js";
import { CODE_ALPHABET, normalizeCode } from "./chat-extensions.js";
import { ApiError } from "./errors.js";
import { uuidv7 } from "./ids.js";
import type { Right, Role } from "./roles.js";

/**
 * Chat-Konten (Entscheidung 0042, Abschnitt 3): Ein Chat-Konto (Dienst + Kennung des Nutzers, z. B. `telegram` + `123456`) wird an einen
 * Quine-Benutzer gebunden, wie Ticket-Logins (`TicketIdentities`). Die Bindung ist eine Zeile in `AuthStore.identities` (Anbieter = Dienst,
 * `subject` = Kennung des Nutzers im Dienst). **Eine solche Identität taugt nie zum Anmelden** (siehe `isChatProvider` und `AuthService`).
 *
 * Binden per Einmalcode: Der Benutzer fordert in der Web-API einen Code an und schickt ihn dem Bot als Direktnachricht. Der Code ist
 * zufällig (40 Bit), 10 Minuten gültig, einmal nutzbar, wird nur als SHA-256 im Arbeitsspeicher gehalten und nie geloggt; falsche
 * Versuche sind je Konto und insgesamt begrenzt.
 */

/** Dienste, deren Identitäten nie zum Anmelden taugen (der Anbieter einer Identität ist hier der Chat-Dienst) */
export const CHAT_PROVIDERS: readonly string[] = ["discord", "matrix", "slack", "teams", "telegram"];
export const isChatProvider = (provider: string): boolean => CHAT_PROVIDERS.includes(provider);

/**
 * Gelöste Chat-Konten: Das SDK kennt kein `delete` für Identitäten (`Repo` hat nur get/list/insert/update, Vorschlag in `inbox/`);
 * eine gelöste Bindung bekommt daher einen Grabstein als `subject`. Er passt nie zu einem Konto im Dienst und wird nirgends angezeigt.
 */
export const UNBOUND_PREFIX = "~unbound:";
export const isUnbound = (identity: { subject: string }): boolean => identity.subject.startsWith(UNBOUND_PREFIX);

export const CODE_TTL_MS = 10 * 60_000;
export const CODE_LENGTH = 8;
/** Falsche Versuche je Chat-Konto, danach Sperre */
export const MAX_ATTEMPTS = 5;
export const ATTEMPT_WINDOW_MS = 15 * 60_000;
/** Falsche Versuche aller Konten zusammen im Fenster, danach Sperre für alle (gegen verteiltes Raten) */
export const MAX_GLOBAL_ATTEMPTS = 50;
export const GLOBAL_WINDOW_MS = 10 * 60_000;
/** Höchstzahl der Chat-Konten je Benutzer und Dienst */
export const MAX_ACCOUNTS_PER_USER = 5;

/** Ergebnis der Zuordnung eines Chat-Kontos */
export type ChatIdentity =
  | { kind: "none" }
  | { kind: "user"; userId: Id; name: string; disabled: boolean; can(right: Right, projectId: Id): boolean };

export type RedeemResult =
  | { status: "bound"; userId: Id; userName: string }
  | { status: "invalid" }
  | { status: "locked" }
  /** Das Chat-Konto gehört schon einem anderen (oder demselben) Benutzer */
  | { status: "conflict" }
  /** Der Benutzer ist gesperrt oder weg, oder hat schon zu viele Konten */
  | { status: "refused" };

export interface ChatAccountView {
  id: Id;
  service: string;
  /** Kennung im Dienst (nur zur Anzeige) */
  subject: string;
  name?: string;
}

export interface ChatAccountsDeps {
  /** Auth-Speicher des Storage-Plugins (ohne: es gibt keine Konten) */
  store?: Pick<AuthStore, "identities" | "users"> | undefined;
  access: Pick<Access, "can">;
  now: () => Date;
  log?: Pick<Logger, "warn">;
}

interface CodeEntry {
  userId: Id;
  service: string;
  expires: number;
}

const hash = (code: string): string => createHash("sha256").update(normalizeCode(code)).digest("hex");

export class ChatAccounts {
  /** Einmalcodes: SHA-256 → Eintrag (nur im Arbeitsspeicher) */
  private readonly codes = new Map<string, CodeEntry>();
  private readonly failures = new Map<string, { count: number; first: number }>();
  private globalFailures: number[] = [];
  private readonly warned = new Set<string>();

  constructor(private readonly deps: ChatAccountsDeps) {}

  /** Gibt es Konten (Speicher mit auth-Unterstützung)? */
  get available(): boolean {
    return this.deps.store !== undefined;
  }

  private get nowMs(): number {
    return this.deps.now().getTime();
  }

  // ---- Einmalcode ----------------------------------------------------------------------

  /** Neuer Einmalcode für den Benutzer und den Dienst; ein früherer Code desselben Paars wird ungültig. */
  async issueCode(userId: Id, service: string): Promise<{ code: string; expiresAt: string }> {
    const store = this.deps.store;
    if (!store) throw new ApiError(404, "auth_disabled", "Chat-Konten gibt es nur mit einem auth-Plugin");
    if (!isChatProvider(service)) throw new ApiError(400, "unknown_service", `Unbekannter Chat-Dienst: ${service.slice(0, 40)}`);
    const user = await store.users.get(userId);
    if (!user || user.disabled) throw new ApiError(403, "forbidden", "Der Benutzer ist gesperrt oder unbekannt");
    this.purge();
    for (const [key, entry] of this.codes) if (entry.userId === userId && entry.service === service) this.codes.delete(key);
    let raw = "";
    for (let i = 0; i < CODE_LENGTH; i++) raw += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const expires = this.nowMs + CODE_TTL_MS;
    this.codes.set(hash(raw), { userId, service, expires });
    return { code: `${raw.slice(0, 4)}-${raw.slice(4)}`, expiresAt: new Date(expires).toISOString() };
  }

  /** Anzahl gültiger Codes (Tests) */
  get pendingCodes(): number {
    this.purge();
    return this.codes.size;
  }

  private purge(): void {
    const now = this.nowMs;
    for (const [key, entry] of this.codes) if (entry.expires <= now) this.codes.delete(key);
    for (const [key, f] of this.failures) if (f.first + ATTEMPT_WINDOW_MS <= now) this.failures.delete(key);
    this.globalFailures = this.globalFailures.filter((t) => t + GLOBAL_WINDOW_MS > now);
  }

  private locked(key: string): boolean {
    this.purge();
    return this.globalFailures.length >= MAX_GLOBAL_ATTEMPTS || (this.failures.get(key)?.count ?? 0) >= MAX_ATTEMPTS;
  }

  private fail(key: string): void {
    const now = this.nowMs;
    const f = this.failures.get(key);
    this.failures.set(key, f ? { count: f.count + 1, first: f.first } : { count: 1, first: now });
    this.globalFailures.push(now);
  }

  /**
   * Löst einen Einmalcode ein: bindet das Chat-Konto (`service` + `subject`) an den Benutzer, der ihn angefordert hat. Ein Code gilt einmal;
   * ein falscher oder abgelaufener zählt als Fehlversuch des Kontos. Ein Konto, das schon gebunden ist, wird nie umgebunden (erst lösen).
   */
  async redeem(service: string, subject: string, displayName: string | undefined, code: string): Promise<RedeemResult> {
    const store = this.deps.store;
    if (!store || !isChatProvider(service) || subject === "") return { status: "invalid" };
    const key = `${service}\u0000${subject}`;
    if (this.locked(key)) return { status: "locked" };
    const digest = hash(code);
    const entry = this.codes.get(digest);
    if (!entry || entry.expires <= this.nowMs || entry.service !== service) {
      this.fail(key);
      return { status: "invalid" };
    }
    this.codes.delete(digest); // einmal nutzbar, auch wenn die Bindung danach scheitert
    const user = await store.users.get(entry.userId);
    if (!user || user.disabled) return { status: "refused" };
    const existing = (await store.identities.list({ provider: service })).filter((i) => !isUnbound(i) && (i.subject === subject || i.userId === user.id));
    if (existing.some((i) => i.subject === subject)) return { status: "conflict" };
    if (existing.length >= MAX_ACCOUNTS_PER_USER) return { status: "refused" };
    const login = displayName === undefined ? undefined : displayName.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 100);
    try {
      await store.identities.insert({ id: uuidv7(), provider: service, subject, userId: user.id, ...(login === undefined || login === "" ? {} : { login }) });
    } catch {
      return { status: "conflict" }; // gleichzeitig gebunden (eindeutig je Anbieter und Subject)
    }
    this.failures.delete(key);
    return { status: "bound", userId: user.id, userName: user.displayName };
  }

  // ---- Zuordnung -----------------------------------------------------------------------

  /**
   * Ordnet ein Chat-Konto einem Benutzer zu. Mit Benutzer gelten dessen Rechte im Projekt (wie in der Web-UI), ein gesperrter Benutzer darf
   * nichts. Mehrdeutig (mehrere Benutzer mit demselben Konto): fail closed, wie gesperrt.
   */
  async resolve(service: string, subject: string): Promise<ChatIdentity> {
    const store = this.deps.store;
    if (!store || !isChatProvider(service) || subject === "") return { kind: "none" };
    const rows = (await store.identities.list({ provider: service })).filter((i) => !isUnbound(i) && i.subject === subject);
    if (rows.length === 0) return { kind: "none" };
    const userIds = [...new Set(rows.map((r) => r.userId))];
    if (userIds.length > 1) {
      const key = `${service}:${subject}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        this.deps.log?.warn("Mehrere Benutzer mit demselben Chat-Konto: niemand darf per Chat handeln", { service });
      }
      return { kind: "user", userId: userIds[0] as Id, name: "", disabled: true, can: () => false };
    }
    const userId = userIds[0] as Id;
    const user = await store.users.get(userId);
    if (!user) return { kind: "none" };
    const actor = { id: user.id, role: user.role as Role };
    return { kind: "user", userId, name: user.displayName, disabled: user.disabled, can: (right, projectId) => !user.disabled && this.deps.access.can(actor, right, projectId) };
  }

  // ---- Verwaltung ----------------------------------------------------------------------

  async list(userId: Id): Promise<ChatAccountView[]> {
    const store = this.deps.store;
    if (!store) return [];
    return (await store.identities.list())
      .filter((i) => i.userId === userId && isChatProvider(i.provider) && !isUnbound(i))
      .map((i) => ({ id: i.id, service: i.provider, subject: i.subject, ...(i.login === undefined ? {} : { name: i.login }) }));
  }

  /** Löst ein Chat-Konto; nur das eigene (oder als Admin ein beliebiges). 404, wenn es das Konto nicht gibt. */
  async unbind(userId: Id, id: Id, admin: boolean): Promise<ChatAccountView> {
    const store = this.deps.store;
    if (!store) throw new ApiError(404, "auth_disabled", "Chat-Konten gibt es nur mit einem auth-Plugin");
    const row = await store.identities.get(id);
    if (!row || !isChatProvider(row.provider) || isUnbound(row) || (row.userId !== userId && !admin)) throw new ApiError(404, "not_found", "Chat-Konto nicht gefunden");
    await store.identities.update(id, { subject: `${UNBOUND_PREFIX}${id}`, login: "" });
    return { id: row.id, service: row.provider, subject: row.subject, ...(row.login === undefined ? {} : { name: row.login }) };
  }
}
