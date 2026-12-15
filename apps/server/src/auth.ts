import { createHash, randomBytes } from "node:crypto";
import type { AuthProvider, AuthStartResult, AuthStore, Session, StorageProvider, User, UserIdentity, UserRole } from "@quine/plugin-sdk";
import type { LoadedPlugin } from "@quine/core";
import type { Role } from "./roles.js";
import type { ServerConfig } from "./config.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";
import { isChatProvider, isUnbound } from "./chat-accounts.js";
import { LOCAL_PROVIDER } from "./credentials.js";

/** Laufzeiten (Entscheidung 0017): Sitzung 7 Tage gleitend, höchstens 30 Tage; `state` 10 Minuten. */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
export const SESSION_MAX_MS = 30 * 24 * 60 * 60_000;
export const STATE_TTL_MS = 10 * 60_000;
/** Die Sitzung wird höchstens einmal je Minute neu geschrieben. */
const RENEW_AFTER_MS = 60_000;
const MAX_FAIL_DELAY_MS = 5000;
/** Zähler der Fehlversuche: Einträge älter als 1 h entfallen, höchstens so viele Einträge (Schutz vor vielen erfundenen Namen). */
const FAIL_TTL_MS = 3_600_000;
const FAIL_MAX_ENTRIES = 1000;
const FAIL_USER_FIELDS = ["user", "username", "login", "name"];

/** Wer eine Anfrage stellt. `system` = nur das UI-Token (Skripte, Betreiber), mit Rolle admin. */
export interface Actor {
  id: string;
  displayName: string;
  /** Globale Rolle; bei einem API-Token schon durch dessen Höchstrolle begrenzt */
  role: Role;
  /** Rolle des Benutzers ohne die Grenze des API-Tokens (nur bei Token-Anfragen gesetzt) */
  userRole?: Role;
  /** Höchstrolle des API-Tokens, mit dem die Anfrage kam (nur bei Token-Anfragen gesetzt) */
  tokenMax?: Role;
  /** ID des API-Tokens, mit dem die Anfrage kam (nur bei Token-Anfragen; fürs Audit-Log) */
  tokenId?: string;
  /** Sitzung, mit der die Anfrage kam (fehlt bei `system`) */
  sessionId?: string;
  /** Lokales Passwort muss geändert werden (Entscheidung 0023): bis dahin sperrt der Server fast alle Routen */
  mustChange?: boolean;
}
export const SYSTEM: Actor = { id: "system", displayName: "system", role: "admin" };

/** Eine Sitzung (`sessionId`) bzw. alle Sitzungen eines Benutzers (`userId`) sind beendet: Live-Verbindungen dazu schließen. */
export type SessionEnd = { sessionId: string } | { userId: string };

export interface SessionInfo {
  sessionToken: string;
  expiresAt: string;
  /** Nur bei `true` gesetzt: Die Web-UI schickt sofort auf „Passwort ändern“ */
  mustChange?: boolean;
  user: PublicUser;
}

export interface PublicUser {
  id: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
}

export interface UserView extends PublicUser {
  identities: { provider: string; login?: string; email?: string; avatarUrl?: string }[];
}

/** Ein Benutzer im Export: nur diese Felder. */
export interface ExportedUser {
  id: string;
  displayName: string;
  role: Role;
  disabled: boolean;
  createdAt: string;
  lastLoginAt?: string;
  identities: { provider: string; subject: string; login?: string }[];
}

/** Ergebnis von `importUsers`: Zahlen und übersprungene Benutzer (nur ID und Grund, nie Namen). */
export interface UserImportOutcome {
  created: number;
  existing: number;
  roleChanged: number;
  skipped: { id: string; reason: string }[];
  /** Benutzer, die durch den Import gesperrt wurden (ihre Sitzungen sind gelöscht) */
  endedUsers: string[];
}

export interface ProviderInfo {
  id: string;
  displayName: string;
  /** `redirect` (GitHub, OIDC) oder `form` (Passwort); kommt aus `AuthProvider.kind`, `start` wird dafür nicht aufgerufen */
  kind: AuthProvider["kind"];
}

export interface AuthDeps {
  storage: StorageProvider;
  store: AuthStore;
  plugins: LoadedPlugin<AuthProvider>[];
  config: Pick<ServerConfig, "bootstrapAdmin" | "defaultRole" | "authFailDelayMs">;
  now: () => Date;
  /** Wird gerufen, wenn Sitzungen enden (Abmelden, Sperre); der Server schließt dann die zugehörigen WebSockets. */
  onSessionEnded?: (end: SessionEnd) => void;
  /** Wird gerufen, wenn ein Benutzer gesperrt wird: Seine API-Tokens (Entscheidung 0032) werden widerrufen. */
  onUserDisabled?: (userId: string) => Promise<unknown>;
  /** Erste Zeile, Secrets geschwärzt, gekürzt (`sanitizeMessage` aus quine.ts); zusätzliche Werte werden ebenfalls geschwärzt */
  sanitize: (error: unknown, extraSecrets: readonly string[]) => string;
}

export const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/** `maintainer` steht als Text in `users.role`, der SDK-Typ kennt ihn nicht (inbox/2026-12-11-rollen-sdk.md): der Cast steht nur hier. */
const asSdkRole = (role: Role): UserRole => role as UserRole;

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

  constructor(private readonly deps: AuthDeps) {}

  private get now(): Date {
    return this.deps.now();
  }

  private plugin(id: string): LoadedPlugin<AuthProvider> {
    // Identitäten von Chat-Diensten (Entscheidung 0042) taugen nie zum Anmelden, auch wenn ein Plugin diese Kennung trüge.
    if (isChatProvider(id)) throw notFound("Anmeldeanbieter", id);
    const found = this.deps.plugins.find((p) => p.instance.id === id);
    if (!found) throw notFound("Anmeldeanbieter", id);
    return found;
  }

  /** Freigaberegeln aus der Konfiguration des Plugins. */
  private rules(plugin: LoadedPlugin<AuthProvider>): { users: string[]; groups: string[] } {
    return { users: strings(plugin.config["allowedUsers"]).map(lower), groups: strings(plugin.config["allowedGroups"]).map(lower) };
  }

  providers(): ProviderInfo[] {
    return this.deps.plugins.map((p) => ({ id: p.instance.id, displayName: p.instance.displayName, kind: p.instance.kind }));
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
    // Lokale Benutzer legt ein Admin an und sind damit zugelassen (Entscheidung 0023): leere Listen sperren sie nicht aus.
    if (plugin.instance.id !== LOCAL_PROVIDER && users.length === 0 && groups.length === 0 && this.deps.config.bootstrapAdmin === undefined) {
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
    // Zähler je Quelle und je Benutzername (Formular) bzw. Identität (nach der Anmeldung beim Anbieter), alle nur Verzögerung.
    const keys = [`src|${providerId}|${source}`];
    if (plugin.instance.kind === "form") {
      const field = FAIL_USER_FIELDS.map((f) => input[f]).find((v) => typeof v === "string" && v.trim() !== "");
      if (field !== undefined) keys.push(`user|${providerId}|${lower(field).slice(0, 100)}`);
    }
    try {
      const info = await this.completeInner(plugin, input, callbackUrl, (key) => keys.push(key));
      for (const key of keys) this.failures.delete(key);
      return info;
    } catch (error) {
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) await this.penalize(keys);
      throw error;
    }
  }

  private async completeInner(
    plugin: LoadedPlugin<AuthProvider>,
    input: Record<string, string>,
    callbackUrl: string,
    addKey: (key: string) => void,
  ): Promise<SessionInfo> {
    const provider = plugin.instance;
    const secrets = [...Object.values(input), callbackUrl];
    const kind = provider.kind;
    let expectedState: string | undefined;
    if (kind !== "form") {
      // Redirect: ohne gültigen, einmaligen state keine Anmeldung.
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
    addKey(`id|${provider.id}|${identity.subject.slice(0, 100)}`);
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
      // Vom Admin angelegte lokale Benutzer (Identität vorhanden) sind automatisch zugelassen.
      const isLocalMember = existing !== undefined && identity.provider === LOCAL_PROVIDER;
      if (!isBootstrapLogin && !allowed && !isLocalMember) {
        throw new ApiError(403, "forbidden", "Dieses Konto ist nicht zur Anmeldung freigegeben (allowedUsers/allowedGroups des auth-Plugins).");
      }
      let current: User | undefined = existing ? await store.users.get(existing.userId) : undefined;
      if (current?.disabled) throw new ApiError(403, "forbidden", "Dieses Konto ist gesperrt.");
      if (!current) {
        current = await store.users.insert({
          id: uuidv7(),
          displayName: identity.name?.trim() || identity.login?.trim() || identity.subject,
          role: asSdkRole(isBootstrap ? "admin" : this.deps.config.defaultRole),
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
    const mustChange = (await this.deps.store.credentials.get(user.id))?.mustChange === true;
    return { sessionToken: token, expiresAt, user: toPublic(user), ...(mustChange ? { mustChange } : {}) };
  }

  /** 401 „Anmeldung fehlgeschlagen: <erste Zeile>“; nie Stacktrace, nie Token oder Code. */
  private failed(error: unknown, secrets: readonly string[]): ApiError {
    return new ApiError(401, "unauthorized", `Anmeldung fehlgeschlagen: ${this.deps.sanitize(error, secrets)}`);
  }

  /**
   * Jeder Fehlversuch wartet etwas länger (bis 5 s): das Maximum der Zähler je Quelle, Benutzername und Identität.
   * Nur Verzögerung, nie eine Sperre (Fremde könnten sonst echte Benutzer aussperren). Im Speicher, ein Neustart setzt zurück;
   * Einträge älter als 1 h und alles über 1000 Einträge (die ältesten zuerst) werden verworfen.
   */
  private async penalize(keys: readonly string[]): Promise<void> {
    const nowMs = this.now.getTime();
    // Die Map ist nach letzter Änderung geordnet (beim Zählen neu eingefügt): die ältesten stehen vorn.
    for (const [k, v] of this.failures) {
      if (nowMs - v.at > FAIL_TTL_MS) this.failures.delete(k);
      else break;
    }
    let max = 0;
    for (const key of keys) {
      const count = (this.failures.get(key)?.count ?? 0) + 1;
      this.failures.delete(key);
      this.failures.set(key, { count, at: nowMs });
      max = Math.max(max, count);
    }
    for (const k of this.failures.keys()) {
      if (this.failures.size <= FAIL_MAX_ENTRIES) break;
      this.failures.delete(k);
    }
    const delay = Math.min(MAX_FAIL_DELAY_MS, this.deps.config.authFailDelayMs * max);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
  }

  /** Anzahl gemerkter Zähler (für Tests der Speichergrenze). */
  get failureEntries(): number {
    return this.failures.size;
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
    const mustChange = (await store.credentials.get(user.id))?.mustChange === true;
    return { id: user.id, displayName: user.displayName, role: user.role, sessionId: session.id, ...(mustChange ? { mustChange } : {}) };
  }

  /** Meldet ab: löscht die Sitzung (auch eine schon abgelaufene) und schließt ihre Live-Verbindungen. */
  async logout(token: string): Promise<void> {
    const session: Session | undefined = await this.deps.store.findSessionByHash(hashToken(token));
    if (!session) return;
    await this.deps.store.deleteSession(session.id);
    this.deps.onSessionEnded?.({ sessionId: session.id });
  }

  /** Löscht abgelaufene Sitzungen und nie eingelöste States (stündlich vom Server gerufen). */
  async cleanup(): Promise<void> {
    await this.deps.store.deleteExpired(this.now.toISOString());
  }

  /** Gilt die Sitzung noch? Sie muss existieren, darf nicht abgelaufen sein und der Benutzer nicht gesperrt (Live-Verbindungen). */
  async sessionActive(sessionId: string): Promise<boolean> {
    const session = await this.deps.store.sessions.get(sessionId);
    if (!session || Date.parse(session.expiresAt) <= this.now.getTime()) return false;
    const user = await this.deps.store.users.get(session.userId);
    return user !== undefined && !user.disabled;
  }

  async me(actor: Actor): Promise<(PublicUser | { id: string; displayName: string; role: Role }) & { mustChange?: boolean }> {
    if (actor.id === SYSTEM.id) return { ...SYSTEM };
    const user = await this.deps.store.users.get(actor.id);
    const mustChange = actor.mustChange === true ? { mustChange: true } : {};
    return user ? { ...toPublic(user), ...mustChange } : { ...actor };
  }

  async listUsers(): Promise<UserView[]> {
    const identities = await this.deps.store.identities.list();
    return (await this.deps.store.users.list()).map((u) => ({
      ...toPublic(u),
      identities: identities
        .filter((i) => i.userId === u.id && !isUnbound(i))
        .map((i) => ({
          provider: i.provider,
          ...(i.login === undefined ? {} : { login: i.login }),
          ...(i.email === undefined ? {} : { email: i.email }),
          ...(i.avatarUrl === undefined ? {} : { avatarUrl: i.avatarUrl }),
        })),
    }));
  }

  /**
   * Benutzer für den Export (Entscheidung 0024). Whitelist: nur Felder des SDK (`User`, `UserIdentity`) werden einzeln
   * kopiert, nie ganze Zeilen; Sitzungen, Login-States und Passwort-Hashes (auth-local) bleiben außen vor.
   */
  async exportUsers(): Promise<ExportedUser[]> {
    const identities = await this.deps.store.identities.list();
    return (await this.deps.store.users.list()).map((u) => ({
      id: u.id,
      displayName: u.displayName,
      role: u.role,
      disabled: u.disabled,
      createdAt: u.createdAt,
      ...(u.lastLoginAt === undefined ? {} : { lastLoginAt: u.lastLoginAt }),
      identities: identities
        .filter((i) => i.userId === u.id && !isUnbound(i))
        .map((i) => ({ provider: i.provider, subject: i.subject, ...(i.login === undefined ? {} : { login: i.login }) })),
    }));
  }

  /**
   * Import (Entscheidung 0024): legt Benutzer an und ändert Rollen, innerhalb der Transaktion `tx` des Imports. Gleiche Identität
   * (Anbieter + Subject) = derselbe Benutzer. Neue Benutzer kommen mit ihren Identitäten, ohne Sitzung und ohne Passwort-Hash
   * (auth-local: Zurücksetzen durch einen Admin). Bei vorhandenen ändert sich nur mit `role: true` etwas (Rolle und Sperre).
   * Geschützt (übersprungen, im Ergebnis genannt): Dem importierenden Admin und dem letzten aktiven Admin wird die Admin-Rolle
   * weder genommen noch werden sie gesperrt; nach jedem Wechsel wird neu gezählt.
   */
  async importUsers(
    tx: StorageProvider,
    users: readonly ExportedUser[],
    decisions: Readonly<Record<string, { create: boolean; role: boolean }>>,
    actor: Pick<Actor, "id">,
  ): Promise<UserImportOutcome> {
    const store = tx.auth as AuthStore;
    const out: UserImportOutcome = { created: 0, existing: 0, roleChanged: 0, skipped: [], endedUsers: [] };
    for (const file of users) {
      const decision = decisions[file.id] ?? { create: false, role: false };
      const owners = new Set<string>();
      for (const identity of file.identities) {
        const found = await store.findIdentity(identity.provider, identity.subject);
        if (found) owners.add(found.userId);
      }
      if (owners.size > 1) {
        out.skipped.push({ id: file.id, reason: "Die Identitäten gehören auf dem Ziel zu verschiedenen Benutzern" });
        continue;
      }
      const ownerId = [...owners][0];
      if (ownerId === undefined) {
        if (!decision.create) {
          out.skipped.push({ id: file.id, reason: "nicht angelegt (Entscheidung)" });
          continue;
        }
        if (await store.users.get(file.id)) {
          out.skipped.push({ id: file.id, reason: "ID-Kollision: Die Benutzer-ID gibt es auf dem Ziel schon mit anderen Identitäten" });
          continue;
        }
        await store.users.insert({
          id: file.id,
          displayName: file.displayName,
          role: asSdkRole(file.role),
          disabled: file.disabled,
          createdAt: file.createdAt,
          ...(file.lastLoginAt === undefined ? {} : { lastLoginAt: file.lastLoginAt }),
        });
        for (const identity of file.identities) {
          await store.identities.insert({
            id: uuidv7(),
            provider: identity.provider,
            subject: identity.subject,
            userId: file.id,
            ...(identity.login === undefined ? {} : { login: identity.login }),
          });
        }
        out.created++;
        continue;
      }
      out.existing++;
      const current = await store.users.get(ownerId);
      if (!current || !decision.role) continue;
      if (current.role === file.role && current.disabled === file.disabled) continue;
      const demotes = current.role === "admin" && !current.disabled && (file.role !== "admin" || file.disabled);
      if (demotes) {
        if (current.id === actor.id) {
          out.skipped.push({ id: file.id, reason: "Rolle nicht übernommen: Dem importierenden Admin bleibt die Admin-Rolle" });
          continue;
        }
        const others = (await store.users.list({ role: "admin", disabled: false })).filter((u) => u.id !== current.id);
        if (others.length === 0) {
          out.skipped.push({ id: file.id, reason: "Rolle nicht übernommen: Das ist der letzte aktive Admin" });
          continue;
        }
      }
      await store.users.update(current.id, { role: asSdkRole(file.role), disabled: file.disabled });
      if (file.disabled && !current.disabled) {
        await store.deleteSessionsOf(current.id);
        out.endedUsers.push(current.id);
      }
      out.roleChanged++;
    }
    return out;
  }

  /** Nach dem Commit eines Imports: Live-Verbindungen der gesperrten Benutzer schließen. */
  endSessionsOf(userIds: readonly string[]): Promise<void> {
    for (const id of userIds) this.deps.onSessionEnded?.({ userId: id });
    return this.revokeTokens(userIds);
  }

  /** API-Tokens gesperrter Benutzer widerrufen; ein Fehler hier darf die Sperre nicht rückgängig machen (der Token-Test prüft die Sperre ohnehin). */
  private async revokeTokens(userIds: readonly string[]): Promise<void> {
    for (const id of userIds) await this.deps.onUserDisabled?.(id);
  }

  /** Benutzer mit globaler Rolle und Sperre, ohne Identitäten: für die Mitglieder eines Projekts (Maintainer sehen keine E-Mail-Adressen). */
  async userRoles(): Promise<{ id: string; displayName: string; role: Role; disabled: boolean }[]> {
    return (await this.deps.store.users.list()).map((u) => ({ id: u.id, displayName: u.displayName, role: u.role, disabled: u.disabled }));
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
  async updateUser(id: string, patch: { role?: Role; disabled?: boolean; displayName?: string }): Promise<PublicUser> {
    const result = await this.deps.storage.transaction(async (tx) => {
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
      const { role: newRole, ...rest } = patch;
      const updated = await store.users.update(id, { ...rest, ...(newRole === undefined ? {} : { role: asSdkRole(newRole) }) });
      if (patch.disabled === true) await store.deleteSessionsOf(id);
      return toPublic(updated);
    });
    if (patch.disabled === true) {
      this.deps.onSessionEnded?.({ userId: id });
      await this.revokeTokens([id]);
    }
    return result;
  }
}
