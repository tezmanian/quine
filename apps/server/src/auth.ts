import { createHash, randomBytes } from "node:crypto";
import type { AuthProvider, AuthStartResult, AuthStore, Session, StorageProvider, User, UserIdentity, UserRole } from "@quine/plugin-sdk";
import type { LoadedPlugin } from "@quine/core";
import type { ServerConfig } from "./config.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";

/** Laufzeiten (Entscheidung 0017): Sitzung 7 Tage gleitend, höchstens 30 Tage; `state` 10 Minuten. */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const SESSION_MAX_MS = 30 * 24 * 60 * 60_000;
export const STATE_TTL_MS = 10 * 60_000;
/** Die Sitzung wird höchstens einmal je Minute neu geschrieben. */
const RENEW_AFTER_MS = 60_000;
const MAX_FAIL_DELAY_MS = 5000;

/** Wer eine Anfrage stellt. `system` = nur das UI-Token (Skripte, Betreiber), mit Rolle admin. */
export interface Actor {
  id: string;
  displayName: string;
  role: UserRole;
}
export const SYSTEM: Actor = { id: "system", displayName: "system", role: "admin" };

export interface SessionInfo {
  sessionToken: string;
  expiresAt: string;
  user: PublicUser;
}

export interface PublicUser {
  id: string;
  displayName: string;
  role: UserRole;
  disabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface UserView extends PublicUser {
  identities: { provider: string; login?: string; email?: string; avatarUrl?: string }[];
}

export interface ProviderInfo {
  id: string;
  displayName: string;
  /** `redirect` (GitHub, OIDC), `form` (Passwort) oder `null`, wenn der Anbieter gerade nicht antwortet */
  kind: AuthStartResult["kind"] | null;
}

export interface AuthDeps {
  storage: StorageProvider;
  store: AuthStore;
  plugins: LoadedPlugin<AuthProvider>[];
  config: Pick<ServerConfig, "bootstrapAdmin" | "defaultRole" | "authFailDelayMs" | "webPublicUrl">;
  now: () => Date;
  /** Erste Zeile, Secrets geschwärzt, gekürzt (`sanitizeMessage` aus quine.ts); zusätzliche Werte werden ebenfalls geschwärzt */
  sanitize: (error: unknown, extraSecrets: readonly string[]) => string;
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

const toPublic = (u: User): PublicUser => ({
  id: u.id,
  displayName: u.displayName,
  role: u.role,
  disabled: u.disabled,
  createdAt: u.createdAt,
  ...(u.lastLoginAt === undefined ? {} : { lastLoginAt: u.lastLoginAt }),
});

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : []);
const lower = (s: string): string => s.trim().toLowerCase();

/**
 * Benutzer, Sitzungen und Anmeldung (Entscheidung 0017, Abschnitt 2). Ein auth-Plugin bestätigt nur, wer jemand ist;
 * Freigabe, Benutzer, Rollen und Sitzungen gehören dem Server.
 */
export class AuthService {
  private readonly failures = new Map<string, { count: number; at: number }>();
  private readonly kinds = new Map<string, AuthStartResult["kind"]>();

  constructor(private readonly deps: AuthDeps) {}

  private get now(): Date {
    return this.deps.now();
  }

  private plugin(id: string): LoadedPlugin<AuthProvider> {
    const found = this.deps.plugins.find((p) => p.instance.id === id);
    if (!found) throw notFound("Anmeldeanbieter", id);
    return found;
  }

  /** Freigaberegeln aus der Konfiguration des Plugins. */
  private rules(plugin: LoadedPlugin<AuthProvider>): { users: string[]; groups: string[] } {
    return { users: strings(plugin.config["allowedUsers"]).map(lower), groups: strings(plugin.config["allowedGroups"]).map(lower) };
  }

  async providers(): Promise<ProviderInfo[]> {
    const list: ProviderInfo[] = [];
    for (const p of this.deps.plugins) {
      list.push({ id: p.instance.id, displayName: p.instance.displayName, kind: await this.kindOf(p) });
    }
    return list;
  }

  /** Die Art der Anmeldung steht nur im Ergebnis von `start`; einmal erfragt, wird sie gemerkt. */
  private async kindOf(plugin: LoadedPlugin<AuthProvider>): Promise<AuthStartResult["kind"] | null> {
    const id = plugin.instance.id;
    const known = this.kinds.get(id);
    if (known) return known;
    try {
      const result = await plugin.instance.start({ callbackUrl: `${this.deps.config.webPublicUrl}/auth/callback/${id}` });
      this.kinds.set(id, result.kind);
      return result.kind;
    } catch {
      return null;
    }
  }

  /** Beginnt die Anmeldung. Bei `redirect` merkt sich der Server den `state` (10 Minuten, einmal nutzbar). */
  async start(providerId: string, callbackUrl: string): Promise<AuthStartResult> {
    const plugin = this.plugin(providerId);
    await this.assertOpen(plugin);
    let result: AuthStartResult;
    try {
      result = await plugin.instance.start({ callbackUrl });
    } catch (error) {
      throw this.failed(error, [callbackUrl]);
    }
    this.kinds.set(providerId, result.kind);
    if (result.kind === "redirect") {
      if (typeof result.state !== "string" || result.state.length < 8) {
        throw this.failed(new Error("Der Anbieter hat keinen gültigen state geliefert"), []);
      }
      await this.deps.store.states.insert({
        id: uuidv7(),
        state: result.state,
        provider: providerId,
        expiresAt: new Date(this.now.getTime() + STATE_TTL_MS).toISOString(),
      });
    }
    return result;
  }

  /** Sagt dem Benutzer früh, warum niemand hereinkommt (Aussperrung vermeiden). */
  private async assertOpen(plugin: LoadedPlugin<AuthProvider>): Promise<void> {
    const { users, groups } = this.rules(plugin);
    const count = (await this.deps.store.users.list({}, { limit: 1 })).length;
    if (count === 0) {
      if (this.deps.config.bootstrapAdmin === undefined) {
        throw new ApiError(
          403,
          "no_admin_configured",
          "Es gibt noch keinen Benutzer und QUINE_BOOTSTRAP_ADMIN ist nicht gesetzt: Die Anmeldung startet erst, wenn dort der Login-Name des ersten Admins steht.",
        );
      }
      return;
    }
    // Der Admin aus QUINE_BOOTSTRAP_ADMIN kommt immer herein (so bleibt der Betreiber nicht ausgesperrt).
    if (users.length === 0 && groups.length === 0 && this.deps.config.bootstrapAdmin === undefined) {
      throw new ApiError(
        403,
        "nobody_allowed",
        `Beim Plugin ${plugin.manifest.name} sind allowedUsers und allowedGroups leer: Niemand ist zur Anmeldung freigegeben.`,
      );
    }
  }

  /** Schließt die Anmeldung ab: prüft `state`, fragt das Plugin, wendet die Freigaberegeln an und legt Benutzer und Sitzung an. */
  async complete(providerId: string, input: Record<string, string>, callbackUrl: string, source = "-"): Promise<SessionInfo> {
    const plugin = this.plugin(providerId);
    const key = `${source}|${providerId}`;
    try {
      const info = await this.completeInner(plugin, input, callbackUrl);
      this.failures.delete(key);
      return info;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) await this.penalize(key);
      throw error;
    }
  }

  private async completeInner(plugin: LoadedPlugin<AuthProvider>, input: Record<string, string>, callbackUrl: string): Promise<SessionInfo> {
    const provider = plugin.instance;
    const secrets = [...Object.values(input), callbackUrl];
    const kind = await this.kindOf(plugin);
    let expectedState: string | undefined;
    if (kind !== "form") {
      // Redirect (oder unbekannt): ohne gültigen, einmaligen state keine Anmeldung.
      const given = input["state"];
      const record = typeof given === "string" && given !== "" ? await this.deps.store.consumeState(given, provider.id, this.now.toISOString()) : undefined;
      if (!record) throw new ApiError(401, "unauthorized", "Anmeldung fehlgeschlagen: Der Anmeldevorgang ist unbekannt oder abgelaufen. Bitte noch einmal anmelden.");
      expectedState = record.state;
    }
    let identity;
    try {
      identity = await provider.complete(input, { callbackUrl, ...(expectedState === undefined ? {} : { expectedState }) });
    } catch (error) {
      throw this.failed(error, secrets);
    }
    if (
      typeof identity !== "object" ||
      identity === null ||
      identity.provider !== provider.id ||
      typeof identity.subject !== "string" ||
      identity.subject === ""
    ) {
      throw this.failed(new Error("Der Anbieter hat keine gültige Identität geliefert"), secrets);
    }
    const rules = this.rules(plugin);
    const login = identity.login === undefined ? undefined : lower(identity.login);
    const bootstrap = this.deps.config.bootstrapAdmin === undefined ? undefined : lower(this.deps.config.bootstrapAdmin);
    const groups = (identity.groups ?? []).map(lower);
    const allowed = (login !== undefined && rules.users.includes(login)) || groups.some((g) => rules.groups.includes(g));

    const stamp = this.now.toISOString();
    const user = await this.deps.storage.transaction(async (tx): Promise<User> => {
      const store = tx.auth as AuthStore;
      const hasUsers = (await store.users.list({}, { limit: 1 })).length > 0;
      const existing = await store.findIdentity(identity.provider, identity.subject);
      const isBootstrapLogin = bootstrap !== undefined && login === bootstrap;
      const isBootstrap = !hasUsers && isBootstrapLogin;
      if (!hasUsers && !isBootstrap) {
        throw new ApiError(
          403,
          "forbidden",
          bootstrap === undefined
            ? "Es gibt noch keinen Benutzer und QUINE_BOOTSTRAP_ADMIN ist nicht gesetzt."
            : "Es gibt noch keinen Benutzer: Zuerst muss sich der Admin aus QUINE_BOOTSTRAP_ADMIN anmelden.",
        );
      }
      if (!isBootstrapLogin && !allowed) {
        throw new ApiError(403, "forbidden", "Dieses Konto ist nicht zur Anmeldung freigegeben (allowedUsers/allowedGroups des auth-Plugins).");
      }
      let current: User | undefined = existing ? await store.users.get(existing.userId) : undefined;
      if (current?.disabled) throw new ApiError(403, "forbidden", "Dieses Konto ist gesperrt.");
      if (!current) {
        current = await store.users.insert({
          id: uuidv7(),
          displayName: identity.name?.trim() || identity.login?.trim() || identity.subject,
          role: isBootstrap ? "admin" : this.deps.config.defaultRole,
          disabled: false,
          createdAt: stamp,
        });
      }
      const details = {
        ...(identity.login === undefined ? {} : { login: identity.login }),
        ...(identity.email === undefined ? {} : { email: identity.email }),
        ...(identity.avatarUrl === undefined ? {} : { avatarUrl: identity.avatarUrl }),
      };
      if (existing) await store.identities.update(existing.id, details);
      else {
        const row: UserIdentity = { id: uuidv7(), provider: identity.provider, subject: identity.subject, userId: current.id, ...details };
        await store.identities.insert(row);
      }
      return store.users.update(current.id, { lastLoginAt: stamp });
    });

    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.now.getTime() + SESSION_TTL_MS).toISOString();
    await this.deps.store.sessions.insert({ id: uuidv7(), tokenHash: hashToken(token), userId: user.id, createdAt: stamp, expiresAt, lastSeenAt: stamp });
    return { sessionToken: token, expiresAt, user: toPublic(user) };
  }

  /** 401 „Anmeldung fehlgeschlagen: <erste Zeile>“; nie Stacktrace, nie Token oder Code. */
  private failed(error: unknown, secrets: readonly string[]): ApiError {
    return new ApiError(401, "unauthorized", `Anmeldung fehlgeschlagen: ${this.deps.sanitize(error, secrets)}`);
  }

  /** Jeder Fehlversuch wartet etwas länger (bis 5 s), je Quelle und Anbieter; im Speicher, ein Neustart setzt zurück. */
  private async penalize(key: string): Promise<void> {
    const nowMs = this.now.getTime();
    if (this.failures.size > 1000) {
      for (const [k, v] of this.failures) if (nowMs - v.at > 3_600_000) this.failures.delete(k);
    }
    const entry = this.failures.get(key) ?? { count: 0, at: nowMs };
    entry.count += 1;
    entry.at = nowMs;
    this.failures.set(key, entry);
    const delay = Math.min(MAX_FAIL_DELAY_MS, this.deps.config.authFailDelayMs * entry.count);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }

  /** Sitzung prüfen und gleitend erneuern. `undefined`: unbekannt, abgelaufen oder Benutzer gesperrt. */
  async authenticate(token: string): Promise<Actor | undefined> {
    const store = this.deps.store;
    const session = await store.findSessionByHash(hashToken(token));
    if (!session) return undefined;
    const nowMs = this.now.getTime();
    if (Date.parse(session.expiresAt) <= nowMs) return undefined;
    const user = await store.users.get(session.userId);
    if (!user || user.disabled) return undefined;
    const expiresAt = new Date(Math.min(nowMs + SESSION_TTL_MS, Date.parse(session.createdAt) + SESSION_MAX_MS)).toISOString();
    if (expiresAt !== session.expiresAt && nowMs - Date.parse(session.lastSeenAt) >= RENEW_AFTER_MS) {
      await store.sessions.update(session.id, { lastSeenAt: this.now.toISOString(), expiresAt });
    }
    return { id: user.id, displayName: user.displayName, role: user.role };
  }

  /** Macht die Sitzung ungültig (das Repo kennt kein Löschen: Ablaufzeit auf jetzt). */
  async logout(token: string): Promise<void> {
    const session: Session | undefined = await this.deps.store.findSessionByHash(hashToken(token));
    if (session && Date.parse(session.expiresAt) > this.now.getTime()) {
      await this.deps.store.sessions.update(session.id, { expiresAt: this.now.toISOString() });
    }
  }

  async me(actor: Actor): Promise<PublicUser | { id: string; displayName: string; role: UserRole }> {
    if (actor.id === SYSTEM.id) return { ...SYSTEM };
    const user = await this.deps.store.users.get(actor.id);
    return user ? toPublic(user) : { ...actor };
  }

  async listUsers(): Promise<UserView[]> {
    const identities = await this.deps.store.identities.list();
    return (await this.deps.store.users.list()).map((u) => ({
      ...toPublic(u),
      identities: identities
        .filter((i) => i.userId === u.id)
        .map((i) => ({
          provider: i.provider,
          ...(i.login === undefined ? {} : { login: i.login }),
          ...(i.email === undefined ? {} : { email: i.email }),
          ...(i.avatarUrl === undefined ? {} : { avatarUrl: i.avatarUrl }),
        })),
    }));
  }

  /** Nur Namen für die Anzeige (`createdBy`, `approval.by`): keine Rollen, keine Sperren; gesperrte Benutzer bleiben sichtbar. */
  async userNames(): Promise<{ id: string; displayName: string; avatarUrl?: string }[]> {
    const identities = await this.deps.store.identities.list();
    return (await this.deps.store.users.list()).map((u) => {
      const avatarUrl = identities.find((i) => i.userId === u.id && i.avatarUrl !== undefined)?.avatarUrl;
      return { id: u.id, displayName: u.displayName, ...(avatarUrl === undefined ? {} : { avatarUrl }) };
    });
  }

  /** Rolle, Sperre oder Anzeigename ändern. Sperren löscht alle Sitzungen; der letzte aktive Admin bleibt geschützt. */
  async updateUser(id: string, patch: { role?: UserRole; disabled?: boolean; displayName?: string }): Promise<PublicUser> {
    return this.deps.storage.transaction(async (tx) => {
      const store = tx.auth as AuthStore;
      const user = await store.users.get(id);
      if (!user) throw notFound("Benutzer", id);
      const demotes = user.role === "admin" && !user.disabled && ((patch.role !== undefined && patch.role !== "admin") || patch.disabled === true);
      if (demotes) {
        const others = (await store.users.list({ role: "admin", disabled: false })).filter((u) => u.id !== id);
        if (others.length === 0) {
          throw new ApiError(409, "last_admin", "Das ist der letzte aktive Admin: Er lässt sich weder herabstufen noch sperren.");
        }
      }
      const updated = await store.users.update(id, patch);
      if (patch.disabled === true) await store.deleteSessionsOf(id);
      return toPublic(updated);
    });
  }
}
