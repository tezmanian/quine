import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database, { type Database as SqliteDatabase } from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { AuthStore, EvidenceRecord, Plan, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import { SqliteAuth } from "./auth.js";
import { SqliteJobs } from "./jobs.js";
import { SqliteRepo, type Scope } from "./repo.js";
import { evidence, plans, projects, runs, tasks } from "./schema.js";
import { Mutex } from "./util.js";

/** Ordner mit den von drizzle-kit erzeugten Migrationen (neben `src/` bzw. `dist/`). */
export const MIGRATIONS_FOLDER = resolve(dirname(fileURLToPath(import.meta.url)), "..", "drizzle");

export const MEMORY_PATH = ":memory:";

export interface SqliteStorageOptions {
  /** Pfad der Datenbankdatei, Standard `data/quine.db`. `":memory:"` nur für Tests. */
  path?: string;
  /** Wartezeit auf eine gesperrte Datenbank (anderer Schreiber), Standard 5000 ms. */
  busyTimeoutMs?: number;
  /** Uhr; nur für Tests austauschbar. */
  now?: () => Date;
}

/** `StorageProvider` plus Schließen der Verbindung. */
export interface SqliteStorage extends StorageProvider {
  auth: AuthStore;
  close(): void;
}

export const DEFAULT_PATH = "data/quine.db";

/**
 * Öffnet die Datenbank (legt den Ordner an), schaltet WAL und Fremdschlüssel
 * ein und liefert den Provider. Das Schema legt erst `migrate()` an.
 */
export function createSqliteStorage(options: SqliteStorageOptions = {}): SqliteStorage {
  const path = options.path ?? DEFAULT_PATH;
  const now = options.now ?? (() => new Date());
  if (path !== MEMORY_PATH) mkdirSync(dirname(resolve(path)), { recursive: true });

  const sqlite = new Database(path);
  try {
    sqlite.pragma(`busy_timeout = ${Math.trunc(options.busyTimeoutMs ?? 5000)}`);
    if (path !== MEMORY_PATH) sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("synchronous = NORMAL");
    sqlite.pragma("foreign_keys = ON");
  } catch (error) {
    sqlite.close();
    throw error;
  }
  const db = drizzle(sqlite);
  return new Provider(sqlite, db, now, new Mutex(), undefined);
}

/**
 * Alle Aufrufe am Wurzel-Provider laufen nacheinander (Mutex), weil es pro
 * Verbindung nur eine offene Transaktion geben kann. Der Provider, den
 * `transaction()` an den Callback gibt, nutzt dieselbe Verbindung ohne Sperre.
 */
class Provider implements SqliteStorage {
  readonly id = "sqlite";
  readonly projects: SqliteRepo<Project>;
  readonly tasks: SqliteRepo<Task>;
  readonly plans: SqliteRepo<Plan>;
  readonly runs: SqliteRepo<Run>;
  readonly evidence: SqliteRepo<EvidenceRecord>;
  readonly jobs: SqliteJobs;
  readonly auth: SqliteAuth;

  private readonly scope: Scope;
  private savepoints = 0;

  constructor(
    private readonly sqlite: SqliteDatabase,
    private readonly db: BetterSQLite3Database,
    private readonly now: () => Date,
    private readonly mutex: Mutex,
    /** gesetzt = Provider innerhalb einer offenen Transaktion */
    private readonly inTransaction: true | undefined,
  ) {
    this.scope = inTransaction ? (work) => Promise.resolve().then(work) : (work) => mutex.run(work);
    const json = (...keys: string[]): ReadonlySet<string> => new Set(keys);
    this.projects = new SqliteRepo<Project>("Projekt", db, projects, json(), this.scope);
    this.tasks = new SqliteRepo<Task>("Aufgabe", db, tasks, json("source", "dependsOn", "ignoredDependencies"), this.scope);
    this.plans = new SqliteRepo<Plan>(
      "Plan",
      db,
      plans,
      json("steps", "files", "tests", "risks", "evidenceIds", "author", "approval"),
      this.scope,
    );
    this.runs = new SqliteRepo<Run>("Lauf", db, runs, json("pullRequest"), this.scope);
    this.evidence = new SqliteRepo<EvidenceRecord>("Nachweis", db, evidence, json(), this.scope);
    this.jobs = new SqliteJobs(sqlite, db, this.scope, now);
    this.auth = new SqliteAuth(db, this.scope);
  }

  migrate(): Promise<void> {
    return this.scope(() => {
      migrate(this.db, { migrationsFolder: MIGRATIONS_FOLDER });
    });
  }

  /**
   * Führt `fn` in einer Transaktion aus: Rückgabe = COMMIT, Fehler = ROLLBACK.
   * Außerhalb wartet jeder andere Aufruf am Wurzel-Provider, bis sie endet;
   * `fn` muss deshalb den übergebenen Provider benutzen (nicht den äußeren,
   * das wäre ein Deadlock). Verschachtelt wird ein Savepoint verwendet.
   */
  async transaction<R>(fn: (s: StorageProvider) => Promise<R>): Promise<R> {
    if (this.inTransaction) return this.savepoint(fn);
    return this.mutex.run(async () => {
      this.sqlite.exec("BEGIN IMMEDIATE");
      try {
        const result = await fn(new Provider(this.sqlite, this.db, this.now, this.mutex, true));
        this.sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        if (this.sqlite.inTransaction) this.sqlite.exec("ROLLBACK");
        throw error;
      }
    });
  }

  close(): void {
    this.sqlite.close();
  }

  private async savepoint<R>(fn: (s: StorageProvider) => Promise<R>): Promise<R> {
    const name = `sp_${++this.savepoints}`;
    this.sqlite.exec(`SAVEPOINT ${name}`);
    try {
      const result = await fn(this);
      this.sqlite.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      this.sqlite.exec(`ROLLBACK TO ${name}`);
      this.sqlite.exec(`RELEASE ${name}`);
      throw error;
    }
  }
}
