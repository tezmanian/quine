import { index, integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type {
  AutomationLevel,
  Job,
  Run,
  TaskStatus,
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
    /** JSON: `{ number, url }` des Pull Requests (nicht im SDK-Typ `Run`, siehe ARCHITECTURE.md); NULL, solange keiner offen ist */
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
