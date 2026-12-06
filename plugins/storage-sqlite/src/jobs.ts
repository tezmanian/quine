import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { Database } from "better-sqlite3";
import type { Id, Job, IsoDate, StorageProvider } from "@quine/plugin-sdk";
import { LockLostError, NotFoundError, type Scope } from "./repo.js";
import { jobs } from "./schema.js";
import { toIso, uuidv7 } from "./util.js";

type JobRow = typeof jobs.$inferSelect;
type JobStore = StorageProvider["jobs"];

function toJob(row: JobRow): Job {
  const job: Job = {
    id: row.id,
    kind: row.kind,
    payload: JSON.parse(row.payload) as unknown,
    status: row.status,
    attempts: row.attempts,
  };
  if (row.lockedUntil !== null) job.lockedUntil = row.lockedUntil;
  if (row.lockToken !== null) job.lockToken = row.lockToken;
  if (row.runAfter !== null) job.runAfter = row.runAfter;
  if (row.lastError !== null) job.lastError = row.lastError;
  return job;
}

/**
 * Job-Tabelle. `claim` läuft in einer `BEGIN IMMEDIATE`-Transaktion: SQLite
 * erlaubt nur einen Schreiber zugleich (auch über mehrere Verbindungen oder
 * Prozesse), also sieht jeder Aufrufer den Zustand nach dem vorigen Aufrufer.
 * Innerhalb einer offenen `transaction()` wird daraus ein Savepoint.
 */
export class SqliteJobs implements JobStore {
  constructor(
    private readonly sqlite: Database,
    private readonly db: BetterSQLite3Database,
    private readonly scope: Scope,
    private readonly now: () => Date,
  ) {}

  enqueue(kind: string, payload: unknown, opts: { runAfter?: IsoDate } = {}): Promise<Job> {
    return this.scope(() => {
      const at = this.now();
      const id = uuidv7(at.getTime());
      const stamp = at.toISOString();
      this.db
        .insert(jobs)
        .values({
          id,
          kind,
          payload: JSON.stringify(payload ?? null),
          status: "queued",
          attempts: 0,
          runAfter: opts.runAfter === undefined ? null : toIso(opts.runAfter, "runAfter"),
          createdAt: stamp,
          updatedAt: stamp,
        })
        .run();
      return toJob(this.requireRow(id));
    });
  }

  claim(kinds: string[], lockMs: number): Promise<Job | undefined> {
    if (!Number.isFinite(lockMs) || lockMs <= 0) {
      return Promise.reject(new RangeError(`lockMs muss größer als 0 sein, ist ${String(lockMs)}`));
    }
    return this.scope(() => {
      if (kinds.length === 0) return undefined;
      return this.sqlite
        .transaction((): Job | undefined => {
          const now = this.now();
          const nowIso = now.toISOString();
          const row = this.db
            .select()
            .from(jobs)
            .where(
              and(
                inArray(jobs.kind, kinds),
                or(eq(jobs.status, "queued"), and(eq(jobs.status, "locked"), lte(jobs.lockedUntil, nowIso))),
                or(isNull(jobs.runAfter), lte(jobs.runAfter, nowIso)),
              ),
            )
            // Ältester zuerst; bei gleichem Zeitstempel in Einfügereihenfolge.
            .orderBy(asc(jobs.createdAt), sql`rowid`)
            .limit(1)
            .get();
          if (row === undefined) return undefined;
          this.db
            .update(jobs)
            .set({
              status: "locked",
              lockedUntil: new Date(now.getTime() + lockMs).toISOString(),
              // Bei jeder Vergabe neu: ein früherer Inhaber kann den Job danach nicht mehr abschließen.
              lockToken: randomUUID(),
              attempts: row.attempts + 1,
              updatedAt: nowIso,
            })
            .where(eq(jobs.id, row.id))
            .run();
          return toJob(this.requireRow(row.id));
        })
        .immediate();
    });
  }

  get(id: Id): Promise<Job | undefined> {
    return this.scope(() => {
      const row = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
      return row === undefined ? undefined : toJob(row);
    });
  }

  /**
   * Herzschlag: verlängert die Sperre auf frühestens `jetzt + lockMs` (nie kürzer als bisher).
   * Wie `complete` eine einzige UPDATE-Anweisung mit ID, Token und `status = 'locked'`;
   * danach zählen die betroffenen Zeilen. Eine abgelaufene, aber noch nicht neu vergebene
   * Sperre darf der Inhaber weiter verlängern.
   */
  extend(id: Id, lockToken: string, lockMs: number): Promise<Job> {
    if (!Number.isFinite(lockMs) || lockMs <= 0) {
      return Promise.reject(new RangeError(`lockMs muss größer als 0 sein, ist ${String(lockMs)}`));
    }
    return this.scope(() => {
      const now = this.now();
      const until = new Date(now.getTime() + lockMs).toISOString();
      const result = this.db
        .update(jobs)
        // ISO-Texte gleicher Form sind als Text vergleichbar; `max` behält die spätere Frist.
        .set({ lockedUntil: sql`max(${jobs.lockedUntil}, ${until})`, updatedAt: now.toISOString() })
        .where(and(eq(jobs.id, id), eq(jobs.lockToken, lockToken), eq(jobs.status, "locked")))
        .run();
      if (result.changes === 0) {
        this.requireRow(id); // unbekannte ID: NotFoundError
        throw new LockLostError(id);
      }
      return toJob(this.requireRow(id));
    });
  }

  complete(id: Id, lockToken: string): Promise<void> {
    return this.scope(() => {
      this.finish(id, lockToken, { status: "done", lockedUntil: null, lockToken: null, updatedAt: this.now().toISOString() });
    });
  }

  fail(id: Id, lockToken: string, error: string, retryAfter?: IsoDate): Promise<void> {
    return this.scope(() => {
      const stamp = this.now().toISOString();
      this.finish(
        id,
        lockToken,
        retryAfter === undefined
          ? { status: "failed", lockedUntil: null, lockToken: null, lastError: error, updatedAt: stamp }
          : {
              status: "queued",
              lockedUntil: null,
              lockToken: null,
              runAfter: toIso(retryAfter, "retryAfter"),
              lastError: error,
              updatedAt: stamp,
            },
      );
    });
  }

  /**
   * Ändert den Job nur, wenn ID, Token und `status = locked` zugleich passen:
   * eine einzige UPDATE-Anweisung, danach zählen die betroffenen Zeilen.
   */
  private finish(id: Id, lockToken: string, changes: Partial<typeof jobs.$inferInsert>): void {
    const result = this.db
      .update(jobs)
      .set(changes)
      .where(and(eq(jobs.id, id), eq(jobs.lockToken, lockToken), eq(jobs.status, "locked")))
      .run();
    if (result.changes > 0) return;
    this.requireRow(id); // unbekannte ID: NotFoundError
    throw new LockLostError(id);
  }

  private requireRow(id: Id): JobRow {
    const row = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    if (row === undefined) throw new NotFoundError("Job", id);
    return row;
  }
}
