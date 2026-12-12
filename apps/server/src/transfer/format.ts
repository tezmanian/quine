import { z } from "zod";
import { TASK_STATUSES } from "@quine/core";
import { taskSchema as ciTaskSchema } from "../ci-repair.js";
import { clarificationsExportSchema } from "../clarifications.js";
import { exportedRunUsageSchema } from "../run-usage.js";
import { exportedReviewAgentSchema } from "../review-agent.js";
import { taskSchema as reviewTaskSchema } from "../review-feedback.js";

/**
 * Format der Export-Datei `quine-export-<JJJJ-MM-TT>.json.gz` (Entscheidung 0024). Der Export schreibt es, der Import
 * prüft damit die hochgeladene Datei. Nie enthalten: Secrets, `.env`, Sitzungen, Login-States, Passwort-Hashes, Jobs,
 * Sperren, Meldungen der Worker.
 */

export const EXPORT_FORMAT = "quine-export";
export const EXPORT_VERSION = 1;
/** Obergrenze der Datei, gepackt (beim Export und beim Hochladen): 200 MB. */
export const MAX_EXPORT_BYTES = 200 * 1024 * 1024;
/** Obergrenze der entpackten Datei beim Import (Schutz vor gzip-Bomben): 400 MB. */
export const MAX_IMPORT_UNPACKED_BYTES = 400 * 1024 * 1024;

export const INCLUDED = ["projects", "tasks", "events", "global", "plugins", "users"] as const;
export type Included = (typeof INCLUDED)[number];

// ---------------------------------------------------------------------------
// Auswahl beim Export (Anfrage)
// ---------------------------------------------------------------------------

export const exportRequest = z
  .object({
    projects: z
      .array(z.object({ id: z.string().trim().min(1), tasks: z.boolean().optional(), events: z.boolean().optional() }).strict())
      .default([]),
    global: z.boolean().optional(),
    plugins: z.boolean().optional(),
    users: z.boolean().optional(),
  })
  .strict()
  .superRefine((req, ctx) => {
    const seen = new Set<string>();
    req.projects.forEach((p, i) => {
      if (seen.has(p.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", i, "id"], message: `Projekt ${p.id} ist doppelt gewählt` });
      seen.add(p.id);
      if (p.events === true && p.tasks !== true) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["projects", i, "events"], message: "Lauf-Ereignisse gibt es nur zusammen mit den Aufgaben des Projekts" });
      }
    });
    if (req.projects.length === 0 && req.global !== true && req.plugins !== true && req.users !== true) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: "Nichts ausgewählt: Projekte, globale Einstellungen, Plugin-Konfiguration oder Benutzer wählen" });
    }
  });
export type ExportRequest = z.infer<typeof exportRequest>;

// ---------------------------------------------------------------------------
// Datei
// ---------------------------------------------------------------------------

const id = z.string().min(1);
const settingValues = z.record(z.union([z.number(), z.boolean(), z.string()]));

const projectSchema = z.object({
  id,
  name: z.string(),
  repoUrl: z.string(),
  scmPlugin: z.string(),
  trackerPlugin: z.string().optional(),
  automation: z.enum(["suggest", "semi-auto", "autopilot"]),
  intakeLabel: z.string(),
  maxParallelRuns: z.number().int(),
});

const taskSchema = z.object({
  id,
  projectId: id,
  title: z.string(),
  body: z.string(),
  source: z.object({ kind: z.enum(["chat", "tracker", "schedule", "api"]), externalId: z.string().optional(), url: z.string().optional() }),
  status: z.enum(TASK_STATUSES),
  priority: z.number(),
  dependsOn: z.array(id),
  /** Ältere Exporte kennen das Feld nicht (Entscheidung 0028). */
  ignoredDependencies: z.array(id).optional(),
  createdBy: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

const planSchema = z.object({
  id,
  taskId: id,
  summary: z.string(),
  steps: z.array(z.string()),
  files: z.array(z.string()),
  tests: z.array(z.string()),
  risks: z.array(z.string()),
  evidenceIds: z.array(id),
  author: z.object({ agent: z.string() }),
  approval: z.object({ by: z.string(), at: z.string(), decision: z.enum(["approved", "rejected"]), comment: z.string().optional() }).optional(),
});

const runSchema = z.object({
  id,
  taskId: id,
  phase: z.enum(["analyze", "plan", "build", "check", "review"]),
  agent: z.string(),
  status: z.enum(["queued", "running", "succeeded", "failed", "cancelled", "limit-paused"]),
  startedAt: z.string().optional(),
  finishedAt: z.string().optional(),
  summary: z.string().optional(),
  pullRequest: z.object({ number: z.number(), url: z.string() }).optional(),
});

const outboxEntry = z.union([
  z.object({ taskId: id, kind: z.literal("status"), value: z.string() }),
  z.object({ taskId: id, kind: z.literal("link"), value: z.string(), title: z.string() }),
  z.object({ taskId: id, kind: z.literal("comment"), value: z.string(), planId: id.optional() }),
]);

/** Der Teil von `intake.json`, der zur Aufgabe gehört (`since` steht beim Projekt). */
export const intakeStateSchema = z.object({
  outbox: z.array(outboxEntry),
  reported: z.array(z.string()),
  planCommentAt: z.record(z.string()),
  externalBlockers: z.array(z.string()),
  ticketDeps: z.array(id),
  planExternal: z.array(z.string()),
  /** Ältere Exporte kennen die Felder nicht (Entscheidung 0028). */
  ticketDone: z.array(id).default([]),
  planDone: z.array(id).default([]),
});

/** `reviewAgent` (aus `review-agent.json`) ist optional: Dateien ohne das Feld (ältere Exporte) bleiben gültig. */
const stateSchema = z.object({
  intake: intakeStateSchema.optional(),
  ci: ciTaskSchema.optional(),
  reviews: reviewTaskSchema.optional(),
  reviewAgent: exportedReviewAgentSchema.optional(),
  /** Kosten je Lauf (aus `run-usage.json`, Entscheidung 0035) je Lauf-ID; ältere Exporte kennen das Feld nicht */
  runUsage: exportedRunUsageSchema.optional(),
  /** Verlauf der Klärung (aus `clarifications.json`, Entscheidung 0034); ältere Exporte kennen das Feld nicht */
  clarifications: clarificationsExportSchema.optional(),
  /** Verlauf des Ignorierens von Abhängigkeiten (`ignored-dependencies.json`, Entscheidung 0028); fehlt in älteren Exporten */
  ignoredLog: z.array(z.object({ dependencyId: id, by: z.string(), at: z.string() })).optional(),
});

const patchSchema = z.object({ runId: id, dataBase64: z.string() });
/** Eine Zeile aus `runs/<runId>.jsonl`: Ereignis oder Abschlusszeile `{ truncated: true }`. */
const eventLine = z.object({ at: z.string(), seq: z.number().int().optional(), event: z.record(z.unknown()).optional(), truncated: z.boolean().optional(), message: z.string().optional() });
const eventsSchema = z.object({ runId: id, lines: z.array(eventLine) });

export const exportedTaskSchema = z.object({
  task: taskSchema,
  plans: z.array(planSchema),
  runs: z.array(runSchema),
  state: stateSchema,
  patches: z.array(patchSchema).optional(),
  events: z.array(eventsSchema).optional(),
});

export const exportedProjectSchema = z.object({
  project: projectSchema,
  /** Werte aus dem Register (`settings.json`), nur die in der UI gesetzten */
  settings: settingValues,
  /** Agenten des Projekts (Entscheidung 0036): nur Überschreibungen; fehlt bei älteren Exporten und bei Projekten ohne eigene Liste. Der Import prüft jeden Eintrag. */
  agents: z.array(z.record(z.unknown())).optional(),
  /** Externe MCP-Server des Projekts (Entscheidung 0037) ohne Geheimnisse: nur Verweise `secret:<name>`. Der Import prüft jeden Eintrag erneut. */
  mcpServers: z.array(z.record(z.unknown())).optional(),
  /** Weitere Repos des Projekts (Entscheidung 0039, `repos.json`); fehlt bei älteren Exporten. Der Import prüft die Liste erneut. */
  repos: z.array(z.record(z.unknown())).optional(),
  /** Benachrichtigungsziele des Projekts: Zugangsdaten nur als Verweise `secret:<name>`. Der Import prüft jeden Eintrag erneut; fehlt/älter = keine. */
  notificationTargets: z.array(z.record(z.unknown())).optional(),
  /** Zeitpunkt der letzten Abfrage des Ticketsystems (`since` in `intake.json`); nur mit Aufgaben */
  intakeSince: z.string().optional(),
  tasks: z.array(exportedTaskSchema).optional(),
});

/** Nur diese Felder; ein Passwort-Hash, eine Sitzung oder ein Token macht die Datei ungültig. */
export const exportedUserSchema = z
  .object({
    id,
    displayName: z.string(),
    role: z.enum(["admin", "maintainer", "member", "viewer"]),
    disabled: z.boolean(),
    createdAt: z.string(),
    lastLoginAt: z.string().optional(),
    identities: z.array(z.object({ provider: z.string(), subject: z.string(), login: z.string().optional() }).strict()),
  })
  .strict();

/** Ein Stand der Skill-Sammlung (Entscheidung 0036 D): Dateien als Base64 mit Hash je Datei und über den Baum; der Import rechnet nach. */
export const exportedSkillSchema = z.object({
  name: z.string(),
  stand: z.string(),
  source: z.enum(["upload", "git", "import"]),
  git: z.object({ url: z.string(), commit: z.string(), ref: z.string().optional(), subdir: z.string().optional() }).strict().optional(),
  hash: z.string(),
  /** `kind` schreibt der Export nie (nur normale Dateien); eine Datei mit Symlink oder Sonderdatei wird beim Import abgelehnt */
  files: z.array(z.object({ path: z.string(), mode: z.number().int(), sha256: z.string(), dataBase64: z.string(), kind: z.enum(["file", "symlink", "other"]).optional() })),
});
export type ExportedSkill = z.infer<typeof exportedSkillSchema>;

export const exportFileSchema = z
  .object({
    format: z.literal(EXPORT_FORMAT, { errorMap: () => ({ message: `Keine Quine-Exportdatei (format muss "${EXPORT_FORMAT}" sein)` }) }),
    version: z.literal(EXPORT_VERSION, {
      errorMap: (issue) => ({ message: `Unbekannte Version ${JSON.stringify((issue as { received?: unknown }).received)} der Exportdatei: Diese Quine-Version versteht nur Version ${EXPORT_VERSION}` }),
    }),
    exportedAt: z.string(),
    source: z.object({ quineVersion: z.string() }),
    included: z.array(z.enum(INCLUDED)),
    global: z
      .object({
        settings: settingValues,
        workers: z.record(z.record(z.number())).optional(),
        /** Agenten-Standards (Entscheidung 0036): nur Abweichungen von den eingebauten; fehlt bei älteren Exporten */
        agents: z.record(z.record(z.unknown())).optional(),
        /** Skill-Sammlung (Entscheidung 0036 D): nur die aktuellen Stände; fehlt bei älteren Exporten. Der Import prüft jeden Skill erneut. */
        skills: z.array(exportedSkillSchema).optional(),
        /** Globale Vorlagen für Benachrichtigungsziele (nur Verweise); der Import prüft jeden Eintrag erneut */
        notificationTemplates: z.array(z.record(z.unknown())).optional(),
      })
      .optional(),
    plugins: z.record(z.record(z.unknown())).optional(),
    users: z.array(exportedUserSchema).optional(),
    projects: z.array(exportedProjectSchema),
  });
export type ExportFile = z.infer<typeof exportFileSchema>;

// ---------------------------------------------------------------------------
// Import: Entscheidungen (Anfrage)
// ---------------------------------------------------------------------------

/** Kennung eines Uploads: 32 Hex-Zeichen, vom Server vergeben; nie ein Pfad. */
export const IMPORT_ID = /^[a-f0-9]{32}$/;

export const PROJECT_DECISIONS = ["uebernehmen", "ueberspringen", "einstellungen-ueberschreiben"] as const;
export type ProjectDecision = (typeof PROJECT_DECISIONS)[number];

/**
 * Entscheidungen je Eintrag der Vorschau. Was fehlt, gilt als „nein“ bzw. „überspringen“ (nie still etwas übernehmen).
 * Projekte: Schlüssel = Projekt-ID in der Datei. Benutzer: Schlüssel = Benutzer-ID in der Datei.
 */
export const importDecisions = z
  .object({
    projects: z.record(z.enum(PROJECT_DECISIONS)).default({}),
    global: z.boolean().default(false),
    plugins: z.boolean().default(false),
    users: z.record(z.object({ create: z.boolean().default(false), role: z.boolean().default(false) }).strict()).default({}),
    /** Skill-Sammlung: Schlüssel = Skill-Name in der Datei; Standard „nein“ */
    skills: z.record(z.boolean()).default({}),
  })
  .strict();
export type ImportDecisions = z.infer<typeof importDecisions>;

export const importRequest = z
  .object({ importId: z.string().regex(IMPORT_ID, "Ungültige importId"), decisions: importDecisions.default({}) })
  .strict();
export type ImportRequest = z.infer<typeof importRequest>;
