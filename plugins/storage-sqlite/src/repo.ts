import { and, asc, eq, getTableColumns, sql, type SQL } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import type { Id, Repo } from "@quine/plugin-sdk";

/** Führt synchrone Arbeit im richtigen Rahmen aus (mit Sperre oder innerhalb einer offenen Transaktion). */
export type Scope = <R>(work: () => R) => Promise<R>;

export class NotFoundError extends Error {
  constructor(
    readonly entity: string,
    readonly id: Id,
  ) {
    super(`${entity} ${id} nicht gefunden`);
    this.name = "NotFoundError";
  }
}

/** Der Job gehört nicht mehr dem Aufrufer: Token passt nicht oder der Job ist nicht (mehr) gesperrt. */
export class LockLostError extends Error {
  constructor(readonly jobId: Id) {
    super(`Sperre für Job ${jobId} verloren: Token passt nicht zur aktuellen Vergabe`);
    this.name = "LockLostError";
  }
}

/** Zeile in der Datenbank: Property-Namen wie im SDK-Typ, JSON-Felder als Text, fehlend = NULL. */
type Row = Record<string, unknown>;

/**
 * Generisches `Repo<T>` über eine Drizzle-Tabelle, deren Property-Namen den
 * Feldnamen von `T` entsprechen. `jsonKeys` nennt die Felder, die als JSON-Text
 * abgelegt werden. Optionale Felder werden als NULL gespeichert und beim Lesen
 * weggelassen.
 */
export class SqliteRepo<T extends { id: Id }> implements Repo<T> {
  private readonly columns: Record<string, SQLiteColumn>;

  constructor(
    private readonly entity: string,
    private readonly db: BetterSQLite3Database,
    private readonly table: SQLiteTable,
    private readonly jsonKeys: ReadonlySet<string>,
    private readonly scope: Scope,
  ) {
    this.columns = getTableColumns(table);
  }

  get(id: Id): Promise<T | undefined> {
    return this.scope(() => this.getSync(id));
  }

  list(filter: Partial<T> = {}, opts: { limit?: number; orderBy?: keyof T } = {}): Promise<T[]> {
    return this.scope(() => {
      const conditions: SQL[] = [];
      for (const [key, value] of Object.entries(filter)) {
        if (value === undefined) continue;
        conditions.push(eq(this.column(key), this.encodeValue(key, value)));
      }
      const { limit, orderBy } = opts;
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) {
        throw new RangeError(`limit muss eine ganze Zahl >= 0 sein, ist ${String(limit)}`);
      }
      const order = orderBy === undefined ? [] : [asc(this.column(String(orderBy)))];
      // Gleiche Werte (und ohne orderBy) in Einfügereihenfolge.
      let query = this.db
        .select()
        .from(this.table)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(...order, sql`rowid`)
        .$dynamic();
      if (limit !== undefined) query = query.limit(limit);
      return query.all().map((row) => this.decode(row as Row));
    });
  }

  insert(item: T): Promise<T> {
    return this.scope(() => {
      // Drizzle kennt den Spaltentyp einer generischen Tabelle nicht; die Zeile kommt aus `encode`.
      this.db.insert(this.table).values(this.encode(item as Row) as never).run();
      return this.requireSync(item.id);
    });
  }

  update(id: Id, patch: Partial<T>): Promise<T> {
    return this.scope(() => {
      const current = this.requireSync(id);
      const changes: Row = {};
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue; // nicht angegeben
        if (key === "id") {
          if (value !== id) throw new Error(`${this.entity}: id darf nicht geändert werden`);
          continue;
        }
        this.column(key); // unbekannte Felder abweisen
        changes[key] = value;
      }
      if (Object.keys(changes).length > 0) {
        const row = this.encode({ ...(current as Row), ...changes });
        delete row["id"];
        this.db.update(this.table).set(row as never).where(eq(this.column("id"), id)).run();
      }
      return this.requireSync(id);
    });
  }

  private getSync(id: Id): T | undefined {
    const row = this.db.select().from(this.table).where(eq(this.column("id"), id)).get();
    return row === undefined ? undefined : this.decode(row as Row);
  }

  private requireSync(id: Id): T {
    const item = this.getSync(id);
    if (item === undefined) throw new NotFoundError(this.entity, id);
    return item;
  }

  private column(key: string): SQLiteColumn {
    const column = this.columns[key];
    if (column === undefined) throw new Error(`${this.entity}: unbekanntes Feld "${key}"`);
    return column;
  }

  private encodeValue(key: string, value: unknown): unknown {
    if (value === undefined || value === null) return null;
    return this.jsonKeys.has(key) ? JSON.stringify(value) : value;
  }

  private encode(item: Row): Row {
    const row: Row = {};
    for (const key of Object.keys(this.columns)) row[key] = this.encodeValue(key, item[key]);
    for (const key of Object.keys(item)) this.column(key); // unbekannte Felder sind ein Fehler, nicht still verloren
    return row;
  }

  private decode(row: Row): T {
    const item: Row = {};
    for (const [key, value] of Object.entries(row)) {
      if (value === null) continue;
      item[key] = this.jsonKeys.has(key) && typeof value === "string" ? (JSON.parse(value) as unknown) : value;
    }
    return item as T;
  }
}
