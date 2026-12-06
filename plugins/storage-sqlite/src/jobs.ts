import { and, asc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { Database } from "better-sqlite3";
import type { Id, Job, IsoDate, StorageProvider } from "@factory/plugin-sdk";
import { NotFoundError, type Scope } from "./repo.js";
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
  if (row.runAfter !== null) job.runAfter = row.runAfter;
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

  complete(id: Id): Promise<void> {
    return this.scope(() => {
      this.requireRow(id);
      this.db
        .update(jobs)
        .set({ status: "done", lockedUntil: null, updatedAt: this.now().toISOString() })
        .where(eq(jobs.id, id))
        .run();
    });
  }

  fail(id: Id, error: string, retryAfter?: IsoDate): Promise<void> {
    return this.scope(() => {
      this.requireRow(id);
      const stamp = this.now().toISOString();
      this.db
        .update(jobs)
        .set(
          retryAfter === undefined
            ? { status: "failed", lockedUntil: null, lastError: error, updatedAt: stamp }
            : { status: "queued", lockedUntil: null, runAfter: toIso(retryAfter, "retryAfter"), lastError: error, updatedAt: stamp },
        )
        .where(eq(jobs.id, id))
        .run();
    });
  }

  private requireRow(id: Id): JobRow {
    const row = this.db.select().from(jobs).where(eq(jobs.id, id)).get();
    if (row === undefined) throw new NotFoundError("Job", id);
    return row;
  }
}
