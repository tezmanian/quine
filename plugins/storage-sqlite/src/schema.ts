import { index, integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type {
  AutomationLevel,
  Job,
  Run,
  TaskStatus,
  UserRole,
} from "@quine/plugin-sdk";

/**
 * Schema (ARCHITECTURE.md, „Datenhaltung“): UUIDs als Text, Zeitstempel als
 * ISO-Text (UTC), Arrays und Objekte als JSON-Text. Die Property-Namen sind
 * gleich den Feldnamen der SDK-Typen; nur die Spaltennamen sind snake_case.
 *
 * Nach Änderungen: `pnpm --filter @quine/plugin-storage-sqlite db:generate`
 * und die neue Migration in `drizzle/` einchecken.
 */

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  repoUrl: text("repo_url").notNull(),
  scmPlugin: text("scm_plugin").notNull(),
  trackerPlugin: text("tracker_plugin"),
  automation: text("automation").$type<AutomationLevel>().notNull(),
  intakeLabel: text("intake_label").notNull(),
  maxParallelRuns: integer("max_parallel_runs").notNull(),
});

export const tasks = sqliteTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    title: text("title").notNull(),
    body: text("body").notNull(),
    /** JSON: Task["source"] */
    source: text("source").notNull(),
    status: text("status").$type<TaskStatus>().notNull(),
    priority: integer("priority").notNull(),
    /** JSON: Id[] */
    dependsOn: text("depends_on").notNull(),
    /** JSON: Id[]; NULL = keine ignorierten Abhängigkeiten (ältere Aufgaben) */
    ignoredDependencies: text("ignored_dependencies"),
    /** Wer die Aufgabe angelegt hat (Benutzer-ID, `system`, `github:<login>`); NULL bei älteren Aufgaben */
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("tasks_project_status_idx").on(t.projectId, t.status), index("tasks_status_idx").on(t.status)],
);

export const plans = sqliteTable(
  "plans",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    summary: text("summary").notNull(),
    /** JSON: string[] */
    steps: text("steps").notNull(),
    /** JSON: string[] */
    files: text("files").notNull(),
    /** JSON: string[] */
    tests: text("tests").notNull(),
    /** JSON: string[] */
    risks: text("risks").notNull(),
    /** JSON: Id[] */
    evidenceIds: text("evidence_ids").notNull(),
    /** JSON: Plan["author"] */
    author: text("author").notNull(),
    /** JSON: Plan["approval"], NULL solange nicht entschieden */
    approval: text("approval"),
  },
  (t) => [index("plans_task_idx").on(t.taskId)],
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id),
    phase: text("phase").$type<Run["phase"]>().notNull(),
    agent: text("agent").notNull(),
    status: text("status").$type<Run["status"]>().notNull(),
    startedAt: text("started_at"),
    finishedAt: text("finished_at"),
    summary: text("summary"),
    /** JSON: `{ number, url }` des Pull Requests (`Run.pullRequest`); NULL, solange keiner offen ist */
    pullRequest: text("pull_request"),
  },
  (t) => [index("runs_task_idx").on(t.taskId), index("runs_status_idx").on(t.status)],
);

export const evidence = sqliteTable(
  "evidence",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id),
    claim: text("claim").notNull(),
    source: text("source").notNull(),
    confidence: real("confidence").notNull(),
    coverage: text("coverage").notNull(),
    limits: text("limits").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("evidence_project_idx").on(t.projectId)],
);

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    /** JSON: beliebige Nutzlast (auch `null`) */
    payload: text("payload").notNull(),
    status: text("status").$type<Job["status"]>().notNull(),
    attempts: integer("attempts").notNull().default(0),
    lockedUntil: text("locked_until"),
    runAfter: text("run_after"),
    /** Zufälliger Token der aktuellen Vergabe (`claim`); NULL, solange nicht gesperrt. */
    lockToken: text("lock_token"),
    /** Letzte Fehlermeldung aus `fail()`. */
    lastError: text("last_error"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [index("jobs_claim_idx").on(t.status, t.kind, t.runAfter, t.createdAt)],
);

// ---- Anmeldung (Entscheidung 0017)

export const users = sqliteTable("users", {
  id: text("id").primaryKey(),
  displayName: text("display_name").notNull(),
  role: text("role").$type<UserRole>().notNull(),
  /** 0/1 */
  disabled: integer("disabled", { mode: "boolean" }).notNull().default(false),
  createdAt: text("created_at").notNull(),
  lastLoginAt: text("last_login_at"),
});

export const userIdentities = sqliteTable(
  "user_identities",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    subject: text("subject").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    login: text("login"),
    email: text("email"),
    avatarUrl: text("avatar_url"),
  },
  (t) => [uniqueIndex("user_identities_provider_subject_idx").on(t.provider, t.subject), index("user_identities_user_idx").on(t.userId)],
);

/** Passwort-Hashes (Entscheidung 0023): `id` = Benutzer, `login` klein geschrieben und eindeutig. */
export const userCredentials = sqliteTable(
  "user_credentials",
  {
    id: text("id")
      .primaryKey()
      .references(() => users.id),
    login: text("login").notNull(),
    hash: text("hash").notNull(),
    /** 0/1 */
    mustChange: integer("must_change", { mode: "boolean" }).notNull().default(false),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [uniqueIndex("user_credentials_login_idx").on(t.login)],
);

/** Sitzungen: nur der SHA-256 (hex) des Tokens, nie das Token selbst. */
export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id),
    createdAt: text("created_at").notNull(),
    expiresAt: text("expires_at").notNull(),
    lastSeenAt: text("last_seen_at").notNull(),
  },
  (t) => [uniqueIndex("sessions_token_hash_idx").on(t.tokenHash), index("sessions_user_idx").on(t.userId)],
);

export const authStates = sqliteTable(
  "auth_states",
  {
    id: text("id").primaryKey(),
    state: text("state").notNull(),
    provider: text("provider").notNull(),
    expiresAt: text("expires_at").notNull(),
  },
  (t) => [uniqueIndex("auth_states_state_idx").on(t.state)],
);
