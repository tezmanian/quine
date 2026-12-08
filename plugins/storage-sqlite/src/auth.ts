import { and, eq, gt, lte } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { AuthState, AuthStore, Id, IsoDate, Session, User, UserCredential, UserIdentity } from "@quine/plugin-sdk";
import { SqliteRepo, type Scope } from "./repo.js";
import { authStates, sessions, userCredentials, userIdentities, users } from "./schema.js";

/**
 * Benutzer, Identitäten, Sitzungen und Anmelde-States (Entscheidung 0017).
 * Alle Aufrufe laufen über denselben Scope wie die übrigen Repos (Sperre bzw. offene Transaktion).
 */
export class SqliteAuth implements AuthStore {
  readonly users: SqliteRepo<User>;
  readonly identities: SqliteRepo<UserIdentity>;
  readonly sessions: SqliteRepo<Session>;
  readonly states: SqliteRepo<AuthState>;
  readonly credentials: SqliteRepo<UserCredential>;

  constructor(
    private readonly db: BetterSQLite3Database,
    private readonly scope: Scope,
  ) {
    const none: ReadonlySet<string> = new Set();
    this.users = new SqliteRepo<User>("Benutzer", db, users, none, scope);
    this.identities = new SqliteRepo<UserIdentity>("Identität", db, userIdentities, none, scope);
    this.sessions = new SqliteRepo<Session>("Sitzung", db, sessions, none, scope);
    this.states = new SqliteRepo<AuthState>("State", db, authStates, none, scope);
    this.credentials = new SqliteRepo<UserCredential>("Zugangsdaten", db, userCredentials, none, scope);
  }

  async findIdentity(provider: string, subject: string): Promise<UserIdentity | undefined> {
    return (await this.identities.list({ provider, subject }, { limit: 1 }))[0];
  }

  async findCredentialByLogin(login: string): Promise<UserCredential | undefined> {
    return (await this.credentials.list({ login: login.toLowerCase() }, { limit: 1 }))[0];
  }

  async findSessionByHash(tokenHash: string): Promise<Session | undefined> {
    return (await this.sessions.list({ tokenHash }, { limit: 1 }))[0];
  }

  /** Ein einziges `DELETE … RETURNING`: zwei gleichzeitige Aufrufe können den State nicht beide bekommen. */
  consumeState(state: string, provider: string, now: IsoDate): Promise<AuthState | undefined> {
    return this.scope(() => {
      const [row] = this.db
        .delete(authStates)
        .where(and(eq(authStates.state, state), eq(authStates.provider, provider), gt(authStates.expiresAt, now)))
        .returning()
        .all();
      return row;
    });
  }

  deleteSessionsOf(userId: Id): Promise<void> {
    return this.scope(() => {
      this.db.delete(sessions).where(eq(sessions.userId, userId)).run();
    });
  }

  deleteSession(id: Id): Promise<void> {
    return this.scope(() => {
      this.db.delete(sessions).where(eq(sessions.id, id)).run();
    });
  }

  /** Je Tabelle ein einziges `DELETE`. */
  deleteExpired(now: IsoDate): Promise<void> {
    return this.scope(() => {
      this.db.delete(sessions).where(lte(sessions.expiresAt, now)).run();
      this.db.delete(authStates).where(lte(authStates.expiresAt, now)).run();
    });
  }
}
