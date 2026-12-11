import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import { PROJECT_ROLES, type ProjectRole } from "./roles.js";

/**
 * Projektrollen (Entscheidung 0038, Abschnitt 2): eine Rolle je Benutzer und Projekt, die die globale überschreibt (auch `none` =
 * kein Zugang), mit Verlauf (wer, wann, alt → neu). Das Plugin-SDK kennt dafür keine Tabelle (inbox/2026-12-11-rollen-sdk.md);
 * deshalb liegt der Speicher wie `settings-history.json` als Datei neben der Datenbank: `<dataDir>/project-roles.json`. Nur der
 * Server schreibt, atomar (temporäre Datei, dann `rename`), Schreibvorgänge nacheinander. Die Schnittstelle `ProjectRoles` ist
 * klein, damit ein Repo in der Datenbank sie später ersetzen kann. Auch der Merker der einmaligen Übernahme (`migration`) liegt hier.
 *
 * Nach `load()` sind alle Lesezugriffe synchron (der Stand liegt im Speicher); so prüfen Filter für SSE und MCP ohne Umweg.
 */

export const MAX_ROLE_HISTORY = 200;

const roleSchema = z.enum(PROJECT_ROLES as [ProjectRole, ...ProjectRole[]]);
export const roleChangeSchema = z.object({
  userId: z.string(),
  /** Vorherige Projektrolle; `null` = es gab keine (es galt die globale Rolle) */
  from: roleSchema.nullable(),
  /** Neue Projektrolle; `null` = entfernt (es gilt wieder die globale Rolle) */
  to: roleSchema.nullable(),
  by: z.string(),
  byId: z.string(),
  at: z.string(),
});
export type RoleChange = z.infer<typeof roleChangeSchema>;

const migrationSchema = z.object({
  /** Wann die Übernahme lief */
  at: z.string(),
  /** Wie viele Benutzer von `member` zu `maintainer` wurden */
  users: z.number().int().min(0),
  /** Hinweis für Admins offen (bis zur Quittierung) */
  notice: z.boolean(),
  /** IDs der hochgestuften Benutzer (Protokoll; ältere Merker haben das Feld nicht) */
  userIds: z.array(z.string()).optional(),
});
export type RoleMigration = z.infer<typeof migrationSchema>;

const stateSchema = z.object({
  roles: z.record(z.record(roleSchema)).default({}),
  history: z.record(z.array(roleChangeSchema)).default({}),
  migration: migrationSchema.optional(),
});
type State = z.infer<typeof stateSchema>;

/** Wer ändert (für den Verlauf) */
export interface RoleActorRef {
  id: string;
  displayName: string;
}

export interface ProjectRoles {
  /** Liest den Stand; vor allen anderen Aufrufen zu rufen (danach sind Lesezugriffe synchron) */
  load(): Promise<void>;
  /** Eintrag des Benutzers im Projekt; `undefined`: keiner (es gilt die globale Rolle) */
  roleOf(userId: string, projectId: Id): ProjectRole | undefined;
  /** Alle Einträge eines Projekts */
  list(projectId: Id): { userId: string; role: ProjectRole }[];
  /** Alle Einträge eines Benutzers */
  rolesOf(userId: string): { projectId: Id; role: ProjectRole }[];
  /** Setzt die Rolle; gibt die Änderung zurück, `undefined` wenn nichts anders wurde */
  set(projectId: Id, userId: string, role: ProjectRole, by: RoleActorRef): Promise<RoleChange | undefined>;
  /** Entfernt den Eintrag (es gilt wieder die globale Rolle) */
  remove(projectId: Id, userId: string, by: RoleActorRef): Promise<RoleChange | undefined>;
  /** Verlauf eines Projekts, neueste zuerst */
  history(projectId: Id): RoleChange[];
  /** Zustand der einmaligen Übernahme `member` → `maintainer` */
  migration(): RoleMigration | undefined;
  setMigration(value: RoleMigration): Promise<void>;
}

export class ProjectRoleStore implements ProjectRoles {
  private state: State = { roles: {}, history: {} };
  private loaded: Promise<void> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now: () => Date }) {
    this.file = join(deps.dataDir, "project-roles.json");
  }

  load(): Promise<void> {
    this.loaded ??= this.read().then((s) => void (this.state = s));
    return this.loaded;
  }

  roleOf(userId: string, projectId: Id): ProjectRole | undefined {
    return this.state.roles[projectId]?.[userId];
  }

  list(projectId: Id): { userId: string; role: ProjectRole }[] {
    return Object.entries(this.state.roles[projectId] ?? {}).map(([userId, role]) => ({ userId, role }));
  }

  rolesOf(userId: string): { projectId: Id; role: ProjectRole }[] {
    const out: { projectId: Id; role: ProjectRole }[] = [];
    for (const [projectId, users] of Object.entries(this.state.roles)) {
      const role = users[userId];
      if (role !== undefined) out.push({ projectId, role });
    }
    return out;
  }

  history(projectId: Id): RoleChange[] {
    return structuredClone([...(this.state.history[projectId] ?? [])].reverse());
  }

  migration(): RoleMigration | undefined {
    return this.state.migration === undefined ? undefined : { ...this.state.migration };
  }

  async setMigration(value: RoleMigration): Promise<void> {
    await this.change((state) => void (state.migration = { ...value }));
  }

  set(projectId: Id, userId: string, role: ProjectRole, by: RoleActorRef): Promise<RoleChange | undefined> {
    return this.apply(projectId, userId, role, by);
  }

  remove(projectId: Id, userId: string, by: RoleActorRef): Promise<RoleChange | undefined> {
    return this.apply(projectId, userId, null, by);
  }

  private async apply(projectId: Id, userId: string, to: ProjectRole | null, by: RoleActorRef): Promise<RoleChange | undefined> {
    let change: RoleChange | undefined;
    await this.change((state) => {
      const from = state.roles[projectId]?.[userId] ?? null;
      if (from === to) return;
      change = { userId, from, to, by: by.displayName, byId: by.id, at: this.deps.now().toISOString() };
      const users = { ...(state.roles[projectId] ?? {}) };
      if (to === null) delete users[userId];
      else users[userId] = to;
      if (Object.keys(users).length === 0) delete state.roles[projectId];
      else state.roles[projectId] = users;
      state.history[projectId] = [...(state.history[projectId] ?? []), change].slice(-MAX_ROLE_HISTORY);
    });
    return change;
  }

  /** Ändert den Stand: Kopie, schreiben, dann übernehmen. Wirft `mutate`, bleibt alles beim Alten. */
  private async change(mutate: (state: State) => void): Promise<void> {
    const job = this.chain.then(async () => {
      await this.load();
      const next = structuredClone(this.state);
      mutate(next);
      await this.write(next);
      this.state = next;
    });
    this.chain = job.catch(() => undefined);
    await job;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("project-roles.json konnte nicht gelesen werden; es gilt: keine Projektrollen", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { roles: {}, history: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("project-roles.json ist beschädigt und wird ignoriert; es gilt: keine Projektrollen", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { roles: {}, history: {} };
    }
  }

  private async write(state: State): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await rename(tmp, this.file);
  }
}
