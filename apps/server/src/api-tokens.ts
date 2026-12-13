import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import type { Actor } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";
import { ROLES, minRole, rankOf, type Role } from "./roles.js";

/**
 * Persönliche API-Tokens (Entscheidung 0032, Regel 2). Die Datei `<dataDir>/api-tokens.json` speichert nur den SHA-256-Hash des
 * Tokens, nie den Klartext; das Token steht einmal in der Antwort des Anlegens. Das Plugin-SDK kennt keine Token-Tabelle
 * (inbox/2026-12-10-mcp-token-speicher.md), deshalb liegt der Speicher wie `settings-history.json` als Datei neben der Datenbank:
 * nur der Server schreibt, atomar (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander. Die Datei gehört nie in einen Export.
 */

/** Präfix: Das Token ist in Logs und Fundstellen als solches erkennbar (Secret-Prüfung, Maskierung). */
export const API_TOKEN_PREFIX = "qat_";
export const MAX_TOKEN_DAYS = 90;
export const DEFAULT_TOKEN_DAYS = 30;
export const MAX_TOKENS_PER_USER = 20;
const MAX_NAME = 100;
/** `lastUsedAt` wird höchstens einmal je Minute und Token in die Datei geschrieben. */
export const LAST_USED_WRITE_MS = 60_000;
/** Abgelaufene Einträge bleiben noch so lange sichtbar, dann räumt das nächste Schreiben sie weg. */
const EXPIRED_KEEP_MS = 30 * 86_400_000;


const recordSchema = z.object({
  id: z.string().min(1),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  name: z.string(),
  userId: z.string().min(1),
  role: z.enum(ROLES as [Role, ...Role[]]),
  createdAt: z.string(),
  expiresAt: z.string(),
  lastUsedAt: z.string().optional(),
});
type Record_ = z.infer<typeof recordSchema>;
const stateSchema = z.object({ tokens: z.array(recordSchema).default([]) });
type State = z.infer<typeof stateSchema>;

/** Was die API über ein Token zeigt: nie Hash, nie Klartext. */
export interface ApiTokenInfo {
  id: Id;
  name: string;
  userId: string;
  /** Anzeigename des Besitzers (nur für `admin`-Listen sinnvoll) */
  ownerName?: string;
  /** Höchstrolle des Tokens */
  role: Role;
  createdAt: string;
  expiresAt: string;
  lastUsedAt?: string;
  /** Abgelaufen (noch nicht aufgeräumt) */
  expired: boolean;
}

export interface TokenUser {
  displayName: string;
  role: Role;
  disabled: boolean;
}

export interface ApiTokenDeps {
  dataDir: string;
  log: Logger;
  now: () => Date;
  /** Benutzer nachschlagen (Rolle und Sperre gelten bei jedem Aufruf neu) */
  users: (id: string) => Promise<TokenUser | undefined>;
  /** Höchste Rolle, die der Benutzer beim Anlegen vergeben darf (Standard: seine globale Rolle; Entscheidung 0038 Abschnitt 5: auch Rollen in Projekten zählen) */
  ceiling?: (actor: Actor) => Role;
}

/** Ergebnis von `authenticate`: Akteur mit der wirksamen Rolle (kleinere von Token und Benutzer) und das Token. */
export interface TokenAuth {
  actor: Actor;
  token: { id: Id; name: string };
}

export const hashApiToken = (token: string): string => createHash("sha256").update(token).digest("hex");


export const createTokenBody = z
  .object({
    name: z.string().trim().min(1, "Name ist Pflicht").max(MAX_NAME),
    role: z.enum(ROLES as [Role, ...Role[]]).default("viewer"),
    expiresInDays: z.number().int().min(1).max(MAX_TOKEN_DAYS).default(DEFAULT_TOKEN_DAYS),
  })
  .strict();

export class ApiTokenStore {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly lastWrite = new Map<Id, number>();

  constructor(private readonly deps: ApiTokenDeps) {
    this.file = join(deps.dataDir, "api-tokens.json");
  }

  /** Legt ein Token an. Die Höchstrolle darf die eigene (höchste) Rolle nicht übersteigen. Das Klartext-Token steht nur in dieser Antwort. */
  async create(actor: Actor, input: z.infer<typeof createTokenBody>): Promise<{ token: string; info: ApiTokenInfo }> {
    if (actor.id === "system") {
      throw new ApiError(400, "tokens_need_user", "API-Tokens gehören einem angemeldeten Benutzer; mit dem UI-Token allein (Benutzer system) gibt es keine");
    }
    if (rankOf(input.role) > rankOf(this.deps.ceiling?.(actor) ?? actor.role)) {
      throw new ApiError(403, "role_too_high", "Die Höchstrolle eines Tokens darf die eigene Rolle nicht übersteigen");
    }
    const token = `${API_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const now = this.deps.now();
    const record: Record_ = {
      id: uuidv7(),
      hash: hashApiToken(token),
      name: input.name,
      userId: actor.id,
      role: input.role,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + input.expiresInDays * 86_400_000).toISOString(),
    };
    await this.change((state) => {
      if (state.tokens.filter((t) => t.userId === actor.id).length >= MAX_TOKENS_PER_USER) {
        throw new ApiError(409, "too_many_tokens", `Höchstens ${MAX_TOKENS_PER_USER} Tokens je Benutzer: bitte nicht mehr benötigte widerrufen`);
      }
      state.tokens.push(record);
    });
    return { token, info: this.info(record) };
  }

  /** Eigene Tokens; `admin` sieht alle (mit Besitzer). Neueste zuerst. */
  async list(actor: Actor): Promise<ApiTokenInfo[]> {
    await this.chain;
    const all = (await this.load()).tokens;
    const visible = actor.role === "admin" && actor.id !== "system" ? all : all.filter((t) => t.userId === actor.id);
    const out: ApiTokenInfo[] = [];
    for (const record of [...visible].sort((a, b) => b.createdAt.localeCompare(a.createdAt))) {
      const owner = actor.role === "admin" ? await this.deps.users(record.userId) : undefined;
      out.push({ ...this.info(record), ...(owner ? { ownerName: owner.displayName } : {}) });
    }
    return out;
  }

  /** Widerruft ein Token (eigenes; `admin` jedes). Fremde Tokens sind für andere nicht zu erkennen (404). */
  async revoke(actor: Actor, id: Id): Promise<void> {
    await this.change((state) => {
      const index = state.tokens.findIndex((t) => t.id === id);
      const record = state.tokens[index];
      if (record === undefined || (record.userId !== actor.id && !(actor.role === "admin" && actor.id !== "system"))) throw notFound("API-Token", id);
      state.tokens.splice(index, 1);
    });
    this.lastWrite.delete(id);
  }

  /** Widerruft alle Tokens eines Benutzers (Sperre). Gibt die Zahl zurück. */
  async revokeAllOf(userId: string): Promise<number> {
    let count = 0;
    await this.change((state) => {
      const before = state.tokens.length;
      state.tokens = state.tokens.filter((t) => t.userId !== userId);
      count = before - state.tokens.length;
    });
    return count;
  }

  /**
   * Prüft ein Token: bekannter Hash, nicht abgelaufen, Benutzer vorhanden und nicht gesperrt. Die wirksame Rolle ist die kleinere
   * von Token-Höchstrolle und aktueller Rolle des Benutzers (eine spätere Herabstufung wirkt sofort). `undefined` = ungültig.
   */
  async authenticate(token: string): Promise<TokenAuth | undefined> {
    if (!token.startsWith(API_TOKEN_PREFIX) || token.length > 200) return undefined;
    await this.chain;
    const hash = hashApiToken(token);
    const record = (await this.load()).tokens.find((t) => t.hash === hash);
    if (!record) return undefined;
    const nowMs = this.deps.now().getTime();
    if (Date.parse(record.expiresAt) <= nowMs) return undefined;
    const user = await this.deps.users(record.userId);
    if (!user || user.disabled) return undefined;
    this.touch(record, nowMs);
    return { actor: { id: record.userId, displayName: user.displayName, role: minRole(record.role, user.role), userRole: user.role, tokenMax: record.role, tokenId: record.id }, token: { id: record.id, name: record.name } };
  }

  /** `lastUsedAt` sofort im Speicher, in die Datei höchstens einmal je Minute und Token; Fehler stören den Aufruf nicht. */
  private touch(record: Record_, nowMs: number): void {
    record.lastUsedAt = new Date(nowMs).toISOString();
    const last = this.lastWrite.get(record.id);
    if (last !== undefined && nowMs - last < LAST_USED_WRITE_MS) return;
    this.lastWrite.set(record.id, nowMs);
    void this.change(() => undefined).catch((error: unknown) => this.deps.log.warn("api-tokens.json konnte nicht geschrieben werden", { message: String(error instanceof Error ? error.message : error).split("\n")[0] }));
  }

  private info(record: Record_): ApiTokenInfo {
    return {
      id: record.id,
      name: record.name,
      userId: record.userId,
      role: record.role,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      ...(record.lastUsedAt === undefined ? {} : { lastUsedAt: record.lastUsedAt }),
      expired: Date.parse(record.expiresAt) <= this.deps.now().getTime(),
    };
  }

  /** Ändert den Stand: Kopie, schreiben, dann übernehmen. Wirft `mutate`, bleibt alles beim Alten. */
  private async change(mutate: (state: State) => void): Promise<void> {
    const job = this.chain.then(async () => {
      const current = await this.load();
      // `lastUsedAt` wird im geladenen Stand direkt gesetzt (touch); die Kopie nimmt es mit.
      const next: State = structuredClone(current);
      mutate(next);
      const cutoff = this.deps.now().getTime() - EXPIRED_KEEP_MS;
      next.tokens = next.tokens.filter((t) => Date.parse(t.expiresAt) > cutoff);
      await this.write(next);
      this.state = next;
    });
    this.chain = job.catch(() => undefined);
    await job;
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("api-tokens.json konnte nicht gelesen werden; es gilt: keine Tokens", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { tokens: [] };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("api-tokens.json ist beschädigt und wird ignoriert; es gilt: keine Tokens", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { tokens: [] };
    }
  }

  private async write(state: State): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await rename(tmp, this.file);
  }
}
