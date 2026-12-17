import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project, StorageProvider, Task } from "@quine/plugin-sdk";
import { hasTokenPattern } from "./agents.js";
import { AUDIT_FORMATS, countBySeverity, parseAudit, severityRank, SEVERITIES, type AuditFormat, type Finding, type Severity } from "./audit-parsers.js";
import { EMPTY_TICKET_RESULT, type AuditTicketSettings, type AuditTickets, type TicketResult } from "./audit-tickets.js";
import { SYSTEM_AUDIT_ACTOR, type AuditLog } from "./audit-log.js";
import { sanitizeText } from "./clarifications.js";
import { ApiError, notFound } from "./errors.js";
import { uuidv7 } from "./ids.js";

/**
 * Automatisierungen je Projekt (Entscheidung 0047, Baustein A: Gerüst).
 *
 * - Eine Automatisierung hat einen Namen, einen Typ aus der internen Registry (`AUTOMATION_TYPES`, zum Start `audit`), einen Auslöser
 *   (Zeitplan mit festem Intervall oder nach Merge auf main), den Befehl des Projekts, das Format der Ausgabe und ein Zeitlimit.
 *   Standard ist überall **aus**. Es gibt keinen eingebauten Befehl: Er gehört ins Projekt.
 * - Der Server löst aus (Scheduler, Job-Art `automation` an der System-Aufgabe des Projekts, wie Lernlauf und Analyzer). Der Worker führt
 *   den Befehl in der Sandbox aus (ohne Zugangsdaten, mit Zeitlimit) und meldet rohe Ausgabe, Exit-Code, Dauer und Hinweise über die
 *   API; er wertet nichts aus. Nur der Server schreibt: Definitionen in `<dataDir>/projects/<id>/automations.json`, Läufe und
 *   Auslöser-Zustand in `<dataDir>/projects/<id>/automation-runs.json` (das SDK kennt beides nicht).
 * - Die Ausgabe ist fremder Text: Secrets werden zuerst geschwärzt, dann entschärft und gekürzt. Sie gelangt nie in einen Prompt.
 *   Unlesbares oder nicht Ausgeführtes (Zeitlimit, gesperrtes Netz) ist nie „0 Befunde“, sondern „nicht ausgeführt“ mit Grund.
 * - Baustein B: Der Typ `audit` liest die ungekürzte, geschwärzte Ausgabe mit dem Parser des Formats (`audit-parsers.ts`; unlesbar oder
 *   abgeschnitten = Fehler, nie „0 Befunde“) und legt über `audit-tickets.ts` Tickets an (nur bei `automations.audit.createTickets`).
 * - Ein Auslöser gilt erst nach erfolgreicher Übergabe als abgearbeitet; Wiederholungen sind zeitbasiert.
 */

export const AUTOMATION_TRIGGERS = ["schedule", "after-merge"] as const;
export type AutomationTrigger = (typeof AUTOMATION_TRIGGERS)[number];
/** Grund eines Laufs: die beiden Auslöser oder ein Mensch (`manual`) */
export type RunTrigger = AutomationTrigger | "manual";

export const SCHEDULE_INTERVALS = ["daily", "weekly"] as const;
export type ScheduleInterval = (typeof SCHEDULE_INTERVALS)[number];
export const INTERVAL_MS: Readonly<Record<ScheduleInterval, number>> = { daily: 24 * 3_600_000, weekly: 7 * 24 * 3_600_000 };

/** Formate der Ausgabe: je Format ein Parser in `audit-parsers.ts` (die Typprüfung dort verlangt für jedes Format einen) */
export const AUTOMATION_FORMATS = AUDIT_FORMATS;
export type AutomationFormat = AuditFormat;

export const MAX_NAME = 80;
export const MAX_COMMAND = 1000;
export const MIN_TIMEOUT_MINUTES = 1;
export const MAX_TIMEOUT_MINUTES = 120;
export const MAX_AUTOMATIONS_PER_PROJECT = 20;
/** Höchstlänge der gespeicherten Ausgabe je Lauf (Zeichen) */
export const MAX_OUTPUT_CHARS = 20_000;
/** Höchstlänge der Ausgabe, die der Worker melden darf (Zeichen); der Server kürzt weiter */
export const MAX_RAW_OUTPUT_CHARS = 200_000;
export const MAX_STORED_RUNS = 100;
/** Ein vergebener Job gilt höchstens so lange als laufend (ein verschwundener Job blockiert dann nicht für immer) */
export const CLAIM_MAX_AGE_MS = 6 * 3_600_000;
/** Wartezeit bis zum nächsten Versuch nach einem Fehler oder einem „nicht ausgeführt“ (zeitbasiert, übersteht kurze Ausfälle) */
export const RETRY_DELAY_MS = 30 * 60_000;
/** Nach so vielen erfolglosen Versuchen in Folge ist der Auslöser abgearbeitet (Audit-Eintrag, keine Endlosschleife) */
export const MAX_ATTEMPTS = 3;
/** Ein gemerkter Merge-Auslöser verfällt nach dieser Zeit */
export const PENDING_MERGE_MAX_AGE_MS = 72 * 3_600_000;

// ---- Hinweise des Workers und Ergebnis der Auswertung -----------------------------------------------------------

export const RAW_HINTS = ["timeout", "network"] as const;
export type RawHint = (typeof RAW_HINTS)[number];

/** Roh vom Worker: nichts davon ist ausgewertet */
export const rawResultSchema = z
  .object({
    output: z.string().max(MAX_RAW_OUTPUT_CHARS),
    exitCode: z.number().int().nullable(),
    durationMs: z.number().int().min(0).max(24 * 3_600_000),
    hints: z.array(z.enum(RAW_HINTS)).max(RAW_HINTS.length).default([]),
    /** Der Worker hat die Ausgabe am Größenlimit abgeschnitten */
    truncated: z.boolean().default(false),
  })
  .strict();
export type RawResult = z.infer<typeof rawResultSchema>;

export const RUN_STATUSES = ["ok", "error", "not-run"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];

export interface Evaluation {
  status: RunStatus;
  /** Grund bei `error` und `not-run` (kurzer, fester Text) */
  reason?: string;
  exitCode: number | null;
  durationMs: number;
  /** Gekürzte, entschärfte Rohausgabe */
  output: string;
  outputTruncated: boolean;
  /** Typ `audit`: die gelesenen Befunde (nur im Arbeitsspeicher für die Aktionen; gespeichert werden Zahlen und eine gekürzte Liste) */
  findings?: Finding[];
  /** Typ `audit`: Befunde, die der Parser über seiner Obergrenze verworfen hat */
  dropped?: number;
}

/** Die Registry: ein Typ besteht aus erlaubten Auslösern, der Beschreibung des Schritts und einem Auswerter. */
export interface AutomationType {
  id: string;
  triggers: readonly AutomationTrigger[];
  step: { defaultTimeoutMinutes: number; env: "none" };
  /** Setzt die rohe Ausgabe in ein Ergebnis um. `redact` schwärzt Secrets und läuft vor dem Kürzen und vor dem Parser. */
  evaluate(raw: RawResult, helpers: { redact: (text: string) => string; format: AutomationFormat }): Evaluation;
}

/** Schwärzen, entschärfen, kürzen (in dieser Reihenfolge, damit ein halbes Token nie übrig bleibt) */
export function clipOutput(text: string, redact: (t: string) => string): { text: string; truncated: boolean } {
  const redacted = redact(text);
  const clean = sanitizeText(redacted, MAX_OUTPUT_CHARS);
  if (clean.length <= MAX_OUTPUT_CHARS) return { text: clean, truncated: false };
  return { text: `${clean.slice(0, MAX_OUTPUT_CHARS)}\n[… gekürzt]`, truncated: true };
}

/**
 * Baustein A: Die Ausgabe wird nie als „0 Befunde“ gelesen. Zeitlimit und gesperrtes Netz sind „nicht ausgeführt“, ein Exit-Code ≠ 0 mit
 * Ausgabe ist normal (die Werkzeuge melden Befunde so), ein Exit-Code ≠ 0 ohne Ausgabe ist ein Fehler.
 */
export function evaluateRaw(raw: RawResult, helpers: { redact: (text: string) => string }): Evaluation {
  const clipped = clipOutput(raw.output, helpers.redact);
  const base = { exitCode: raw.exitCode, durationMs: raw.durationMs, output: clipped.text, outputTruncated: clipped.truncated || raw.truncated };
  if (raw.hints.includes("network")) return { ...base, status: "not-run", reason: "Netz der Sandbox gesperrt oder Datenbank des Werkzeugs nicht erreichbar" };
  if (raw.hints.includes("timeout")) return { ...base, status: "not-run", reason: "Zeitlimit überschritten" };
  if (raw.exitCode === null) return { ...base, status: "not-run", reason: "Befehl nicht ausgeführt" };
  if (raw.exitCode !== 0 && clipped.text.trim() === "") return { ...base, status: "error", reason: `Exit-Code ${raw.exitCode} ohne Ausgabe` };
  return { ...base, status: "ok" };
}

/**
 * Baustein B: Auswertung des Typs `audit`. Gelesen wird die ungekürzte, geschwärzte Rohausgabe (nicht der gespeicherte, gekürzte Text).
 * Unlesbare Ausgabe ist ein Fehler. Hat der Worker die Ausgabe abgeschnitten, ist der Lauf ebenfalls ein Fehler: Eine unvollständige Liste
 * würde sonst fehlende Befunde als „behoben“ lesen.
 */
function evaluateAudit(raw: RawResult, helpers: { redact: (text: string) => string; format: AutomationFormat }): Evaluation {
  const base = evaluateRaw(raw, helpers);
  if (base.status !== "ok") return base;
  if (raw.truncated) return { ...base, status: "error", reason: "Die Ausgabe wurde abgeschnitten; eine unvollständige Befundliste wird nicht ausgewertet" };
  const parsed = parseAudit(helpers.format, helpers.redact(raw.output));
  if (!parsed.ok) return { ...base, status: "error", reason: parsed.reason };
  return { ...base, findings: parsed.findings, dropped: parsed.dropped };
}

export const AUTOMATION_TYPES: Readonly<Record<string, AutomationType>> = {
  audit: { id: "audit", triggers: ["schedule", "after-merge"], step: { defaultTimeoutMinutes: 10, env: "none" }, evaluate: evaluateAudit },
};
export const AUTOMATION_TYPE_IDS = Object.keys(AUTOMATION_TYPES);

// ---- Definitionen -----------------------------------------------------------------------------------------------------

const triggerSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("schedule"), every: z.enum(SCHEDULE_INTERVALS) }).strict(), z.object({ kind: z.literal("after-merge") }).strict()]);
export type TriggerSpec = z.infer<typeof triggerSchema>;

/** Eingabe beim Anlegen: Befehl ohne Standardwert, `enabled` Standard aus */
export const automationInputSchema = z
  .object({
    name: z.string().trim().min(1, "name darf nicht leer sein").max(MAX_NAME),
    type: z.string().refine((t) => AUTOMATION_TYPE_IDS.includes(t), "unbekannter Typ"),
    trigger: triggerSchema,
    command: z.string().trim().min(1, "command darf nicht leer sein").max(MAX_COMMAND),
    format: z.enum(AUTOMATION_FORMATS),
    timeoutMinutes: z.number().int().min(MIN_TIMEOUT_MINUTES).max(MAX_TIMEOUT_MINUTES).optional(),
    enabled: z.boolean().default(false),
  })
  .strict();
export type AutomationInput = z.input<typeof automationInputSchema>;

export const automationPatchSchema = z
  .object({
    name: automationInputSchema.shape.name.optional(),
    trigger: triggerSchema.optional(),
    command: automationInputSchema.shape.command.optional(),
    format: z.enum(AUTOMATION_FORMATS).optional(),
    timeoutMinutes: z.number().int().min(MIN_TIMEOUT_MINUTES).max(MAX_TIMEOUT_MINUTES).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();
export type AutomationPatch = z.infer<typeof automationPatchSchema>;

export interface Automation {
  id: Id;
  projectId: Id;
  name: string;
  type: string;
  trigger: TriggerSpec;
  command: string;
  format: AutomationFormat;
  timeoutMinutes: number;
  enabled: boolean;
  createdAt: string;
  /** Seit wann ist sie eingeschaltet (Grundlage des ersten Zeitplan-Laufs) */
  enabledAt?: string;
  createdBy: string;
}

const automationSchema = z.object({
  id: z.string(),
  projectId: z.string(),
  name: z.string().max(MAX_NAME),
  type: z.string(),
  trigger: triggerSchema,
  command: z.string().max(MAX_COMMAND),
  format: z.enum(AUTOMATION_FORMATS),
  timeoutMinutes: z.number().int(),
  enabled: z.boolean(),
  createdAt: z.string(),
  enabledAt: z.string().optional(),
  createdBy: z.string(),
});
const definitionsFileSchema = z.object({ version: z.literal(1), automations: z.array(automationSchema) });

/** Der Befehl für Audit-Log und Anzeige: geschwärzt und gekürzt (er ist fremder Konfigurationstext und kann Zugangsdaten enthalten) */
export function shortCommand(command: string, redact: (t: string) => string, max = 80): string {
  const one = redact(command).replace(/\s+/g, " ").trim();
  return one.length <= max ? one : `${one.slice(0, max)}…`;
}

// ---- Läufe und Auslöser-Zustand ---------------------------------------------------------------------------------------

export interface AutomationRun {
  /** Die Lauf-ID des Servers (`Run.id`); eine Wiederholung derselben Meldung legt keinen zweiten Eintrag an */
  id: Id;
  automationId: Id;
  trigger: RunTrigger;
  status: RunStatus;
  reason?: string;
  exitCode: number | null;
  durationMs: number;
  output: string;
  outputTruncated: boolean;
  finishedAt: string;
  /** Typ `audit` (Baustein B): die Befunde, höchster Schweregrad zuerst, auf `MAX_RUN_FINDINGS` gekürzt (Liste, wie `AutomationRunView.findings` der Web-UI) */
  findings?: Finding[];
  /** Typ `audit`: Zahl aller Befunde (auch der gekürzten), insgesamt und nach Schweregrad */
  findingCounts?: { total: number; bySeverity: Record<Severity, number> };
  ticketsCreated?: number;
  ticketsUpdated?: number;
  ticketsResolved?: number;
  /** Befunde ohne Ticket: über der Obergrenze je Lauf, unter dem Mindest-Schweregrad */
  skipped?: { overCap: number; belowMin: number };
  /** Feste Vermerke zum Lauf (z. B. kein Tracker) */
  notes?: string[];
}

/** Höchstzahl der Befunde, die ein Lauf im Protokoll behält */
export const MAX_RUN_FINDINGS = 50;

const findingSchema = z.object({
  package: z.string(),
  version: z.string(),
  severity: z.enum(SEVERITIES),
  advisoryId: z.string(),
  fixedVersion: z.string().optional(),
  path: z.string().optional(),
  title: z.string().optional(),
  note: z.string().optional(),
});

const findingCountsSchema = z.object({ total: z.number().int(), bySeverity: z.record(z.enum(SEVERITIES), z.number().int()) as unknown as z.ZodType<Record<Severity, number>> });

/** Ältere Form (`findings` = Zahlen-Objekt, `findingList` = Liste) wird auf `findingCounts`/`findings` abgebildet */
function migrateRun(raw: unknown): unknown {
  if (typeof raw !== "object" || raw === null) return raw;
  const r = { ...(raw as Record<string, unknown>) };
  const oldCounts = typeof r.findings === "object" && r.findings !== null && !Array.isArray(r.findings);
  if ("findingList" in r || oldCounts) {
    if (oldCounts && r.findingCounts === undefined) r.findingCounts = r.findings;
    if (Array.isArray(r.findingList)) r.findings = r.findingList;
    else if (oldCounts) delete r.findings;
    delete r.findingList;
  }
  return r;
}

const runSchema = z.preprocess(migrateRun, z.object({
  id: z.string(),
  automationId: z.string(),
  trigger: z.enum(["schedule", "after-merge", "manual"]),
  status: z.enum(RUN_STATUSES),
  reason: z.string().optional(),
  exitCode: z.number().int().nullable(),
  durationMs: z.number(),
  output: z.string(),
  outputTruncated: z.boolean(),
  finishedAt: z.string(),
  // Baustein B: optional, damit Läufe aus Baustein A lesbar bleiben
  findings: z.array(findingSchema).optional(),
  findingCounts: findingCountsSchema.optional(),
  ticketsCreated: z.number().int().optional(),
  ticketsUpdated: z.number().int().optional(),
  ticketsResolved: z.number().int().optional(),
  skipped: z.object({ overCap: z.number().int(), belowMin: z.number().int() }).optional(),
  notes: z.array(z.string()).optional(),
}));

/** Zustand der Auslöser je Automatisierung (in der Datei, nicht im Arbeitsspeicher: neustartfest und doppelstartsicher) */
export interface TriggerState {
  /** Letzte erfolgreich übergebene Ausführung (Grundlage des Intervalls) */
  lastRunAt?: string;
  /** Letzter Versuch (Vergabe), auch erfolglos: Grundlage der zeitbasierten Wiederholung */
  lastAttemptAt?: string;
  /** Erfolglose Versuche in Folge */
  attempts?: number;
  /** Gemerkte Merges seit dem letzten abgearbeiteten Lauf */
  merges?: { count: number; since: string };
  /** Ein Mensch hat einen Lauf gewünscht */
  manual?: { at: string; by: string };
  /** Der Job ist vergeben: Auslöser, Zeitpunkt, Zahl der dabei berücksichtigten Merges */
  claimed?: { at: string; trigger: RunTrigger; merges: number };
}
const stateSchema = z.object({
  lastRunAt: z.string().optional(),
  lastAttemptAt: z.string().optional(),
  attempts: z.number().int().optional(),
  merges: z.object({ count: z.number().int(), since: z.string() }).optional(),
  manual: z.object({ at: z.string(), by: z.string() }).optional(),
  claimed: z.object({ at: z.string(), trigger: z.enum(["schedule", "after-merge", "manual"]), merges: z.number().int() }).optional(),
});
const runsFileSchema = z.object({ version: z.literal(1), runs: z.array(runSchema), state: z.record(stateSchema).default({}) });

interface RunsFile {
  runs: AutomationRun[];
  state: Record<Id, TriggerState>;
}

// ---- Speicher ------------------------------------------------------------------------------------------------------

/**
 * Zwei Dateien je Projekt, atomar geschrieben (Datei + rename) und nacheinander über eine Promise-Kette (Muster `ProposalStore`).
 * Eine kaputte Datei gilt als leer (mit Warnung).
 */
export class AutomationStore {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger }) {}

  private path(projectId: Id, name: string): string {
    // Die ID kommt aus der URL: nur sichere Zeichen, nie ein Pfadtrenner oder `..`
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) throw notFound("Projekt", projectId);
    return join(this.deps.dataDir, "projects", projectId, name);
  }

  private async readJson<T>(projectId: Id, name: string, parse: (data: unknown) => T | undefined, empty: T): Promise<T> {
    const file = this.path(projectId, name);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn(`${name} konnte nicht gelesen werden; es gilt: leer`);
      return empty;
    }
    try {
      const parsed = parse(JSON.parse(text));
      if (parsed !== undefined) return parsed;
    } catch {
      /* unten */
    }
    this.deps.log.warn(`${name} ist beschädigt und wird ignoriert; es gilt: leer`);
    return empty;
  }

  private async writeJson(projectId: Id, name: string, data: unknown): Promise<void> {
    const file = this.path(projectId, name);
    await mkdir(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await rename(tmp, file);
  }

  private readDefinitions(projectId: Id): Promise<Automation[]> {
    return this.readJson(
      projectId,
      "automations.json",
      (data) => {
        const p = definitionsFileSchema.safeParse(data);
        return p.success ? (p.data.automations as Automation[]) : undefined;
      },
      [],
    );
  }

  private readRuns(projectId: Id): Promise<RunsFile> {
    return this.readJson(
      projectId,
      "automation-runs.json",
      (data) => {
        const p = runsFileSchema.safeParse(data);
        return p.success ? { runs: p.data.runs as AutomationRun[], state: p.data.state as Record<Id, TriggerState> } : undefined;
      },
      { runs: [], state: {} },
    );
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  async definitions(projectId: Id): Promise<Automation[]> {
    await this.chain;
    return this.readDefinitions(projectId);
  }

  async runsFile(projectId: Id): Promise<RunsFile> {
    await this.chain;
    return this.readRuns(projectId);
  }

  /** Ändert die Definitionen unter der Schreibkette; `fn` gibt die neue Liste (oder `undefined` = nicht schreiben) und das Ergebnis zurück */
  updateDefinitions<T>(projectId: Id, fn: (list: Automation[]) => { list?: Automation[]; result: T }): Promise<T> {
    return this.enqueue(async () => {
      const out = fn(await this.readDefinitions(projectId));
      if (out.list) await this.writeJson(projectId, "automations.json", { version: 1, automations: out.list });
      return out.result;
    });
  }

  /** Ändert Läufe und Auslöser-Zustand unter der Schreibkette */
  updateRuns<T>(projectId: Id, fn: (file: RunsFile) => { file?: RunsFile; result: T }): Promise<T> {
    return this.enqueue(async () => {
      const out = fn(await this.readRuns(projectId));
      if (out.file) await this.writeJson(projectId, "automation-runs.json", { version: 1, runs: out.file.runs.slice(-MAX_STORED_RUNS), state: out.file.state });
      return out.result;
    });
  }
}

// ---- Dienst ------------------------------------------------------------------------------------------------------

/** Was der Scheduler für ein Projekt vergibt (`next`) */
export interface AutomationJob {
  kind: "automation";
  automationId: Id;
  trigger: RunTrigger;
}

/** `claim.automation`: was der Worker für den Lauf braucht. Keine Zugangsdaten, keine Tokens. */
export interface AutomationClaim {
  automationId: Id;
  name: string;
  type: string;
  trigger: RunTrigger;
  command: string;
  timeoutMinutes: number;
  /** Der Stand, auf dem der Befehl läuft: immer der Standard-Branch (nur lesend) */
  ref: "main";
}

export interface AutomationsDeps {
  store: AutomationStore;
  storage: Pick<StorageProvider, "projects">;
  /** System-Aufgabe des Projekts für den Lauf (`Learning.systemTask`) */
  systemTask: (tx: StorageProvider, project: Pick<Project, "id">) => Promise<Task>;
  audit: Pick<AuditLog, "record">;
  /** `automations.enabled` (Projekt-Scope, Standard aus) */
  enabled: (projectId: Id) => boolean;
  /** `automations.timeoutMinutes`: Obergrenze des Zeitlimits */
  maxTimeoutMinutes: (projectId: Id) => number;
  /** Tickets aus Befunden (Baustein B); ohne: Befunde nur im Lauf-Protokoll */
  tickets?: Pick<AuditTickets, "apply" | "forget">;
  /** Einstellungen `automations.audit.*` des Projekts */
  auditSettings?: (projectId: Id) => AuditTicketSettings;
  /** Schwärzt bekannte Secrets und Token-Muster */
  redact: (text: string) => string;
  now: () => Date;
  log: Logger;
}

export class Automations {
  constructor(private readonly deps: AutomationsDeps) {}

  isEnabled(projectId: Id): boolean {
    return this.deps.enabled(projectId);
  }

  private async requireProject(projectId: Id): Promise<void> {
    if (!(await this.deps.storage.projects.get(projectId))) throw notFound("Projekt", projectId);
  }

  private checkTrigger(type: string, trigger: TriggerSpec): void {
    const entry = AUTOMATION_TYPES[type];
    if (!entry) throw new ApiError(400, "invalid_request", "unbekannter Typ");
    if (!entry.triggers.includes(trigger.kind)) throw new ApiError(400, "invalid_request", `Der Typ ${type} erlaubt den Auslöser ${trigger.kind} nicht`);
  }

  /** Der Befehl ist Konfiguration, kein Tresor: Zugangsdaten gehören in die Secrets des Projekts, nie in den Befehl (und die Sandbox hat ohnehin keine). */
  private checkCommand(command: string): void {
    if (hasTokenPattern(command)) throw new ApiError(400, "invalid_request", "command: enthält etwas, das wie ein Token oder Passwort aussieht; Zugangsdaten gehören nicht in den Befehl");
  }

  private cap(projectId: Id, minutes: number): number {
    return Math.max(MIN_TIMEOUT_MINUTES, Math.min(minutes, this.deps.maxTimeoutMinutes(projectId)));
  }

  // ---- Verwaltung (Rechte prüft die Route) --------------------------------------------------------

  async list(projectId: Id): Promise<Automation[]> {
    await this.requireProject(projectId);
    return this.deps.store.definitions(projectId);
  }

  async get(projectId: Id, id: Id): Promise<Automation> {
    const found = (await this.list(projectId)).find((a) => a.id === id);
    if (!found) throw notFound("Automatisierung", id);
    return found;
  }

  async create(projectId: Id, input: z.output<typeof automationInputSchema>, by: string): Promise<Automation> {
    await this.requireProject(projectId);
    this.checkTrigger(input.type, input.trigger);
    this.checkCommand(input.command);
    const stamp = this.deps.now().toISOString();
    const type = AUTOMATION_TYPES[input.type] as AutomationType;
    const created: Automation = {
      id: uuidv7(this.deps.now().getTime()),
      projectId,
      name: input.name,
      type: input.type,
      trigger: input.trigger,
      command: input.command,
      format: input.format,
      timeoutMinutes: input.timeoutMinutes ?? type.step.defaultTimeoutMinutes,
      enabled: input.enabled,
      createdAt: stamp,
      ...(input.enabled ? { enabledAt: stamp } : {}),
      createdBy: by,
    };
    return this.deps.store.updateDefinitions(projectId, (list) => {
      if (list.length >= MAX_AUTOMATIONS_PER_PROJECT) throw new ApiError(409, "too_many_automations", `Höchstens ${MAX_AUTOMATIONS_PER_PROJECT} Automatisierungen je Projekt`);
      if (list.some((a) => a.name === created.name)) throw new ApiError(409, "automation_name_taken", "Es gibt schon eine Automatisierung mit diesem Namen");
      return { list: [...list, created], result: created };
    });
  }

  async update(projectId: Id, id: Id, patch: AutomationPatch): Promise<Automation> {
    await this.requireProject(projectId);
    const stamp = this.deps.now().toISOString();
    const updated = await this.deps.store.updateDefinitions(projectId, (list) => {
      const found = list.find((a) => a.id === id);
      if (!found) throw notFound("Automatisierung", id);
      if (patch.trigger) this.checkTrigger(found.type, patch.trigger);
      if (patch.command !== undefined) this.checkCommand(patch.command);
      if (patch.name !== undefined && list.some((a) => a.id !== id && a.name === patch.name)) throw new ApiError(409, "automation_name_taken", "Es gibt schon eine Automatisierung mit diesem Namen");
      const next: Automation = { ...found };
      if (patch.name !== undefined) next.name = patch.name;
      if (patch.trigger !== undefined) next.trigger = patch.trigger;
      if (patch.command !== undefined) next.command = patch.command;
      if (patch.format !== undefined) next.format = patch.format;
      if (patch.timeoutMinutes !== undefined) next.timeoutMinutes = patch.timeoutMinutes;
      if (patch.enabled !== undefined) {
        next.enabled = patch.enabled;
        if (patch.enabled && !found.enabled) next.enabledAt = stamp;
      }
      return { list: list.map((a) => (a.id === id ? next : a)), result: next };
    });
    if (patch.enabled === false || patch.trigger !== undefined) await this.clearTriggers(projectId, id);
    return updated;
  }

  async remove(projectId: Id, id: Id): Promise<Automation> {
    await this.requireProject(projectId);
    const removed = await this.deps.store.updateDefinitions(projectId, (list) => {
      const found = list.find((a) => a.id === id);
      if (!found) throw notFound("Automatisierung", id);
      return { list: list.filter((a) => a.id !== id), result: found };
    });
    await this.deps.store.updateRuns(projectId, (file) => {
      const { [id]: _gone, ...state } = file.state;
      return { file: { runs: file.runs.filter((r) => r.automationId !== id), state }, result: undefined };
    });
    await this.deps.tickets?.forget(projectId, id);
    return removed;
  }

  async runs(projectId: Id, id: Id): Promise<AutomationRun[]> {
    await this.get(projectId, id);
    return (await this.deps.store.runsFile(projectId)).runs.filter((r) => r.automationId === id).reverse();
  }

  /** Wirft 409, wenn die Einstellung oder die Automatisierung aus ist oder schon ein Lauf ansteht bzw. läuft; 404 ohne Projekt oder Automatisierung. */
  async requestRun(projectId: Id, id: Id, by: string): Promise<{ requestedAt: string }> {
    const automation = await this.get(projectId, id);
    if (!this.deps.enabled(projectId)) throw new ApiError(409, "automations_disabled", "Automatisierungen sind für dieses Projekt nicht eingeschaltet (automations.enabled)");
    if (!automation.enabled) throw new ApiError(409, "automation_disabled", "Die Automatisierung ist ausgeschaltet");
    const at = this.deps.now().toISOString();
    await this.deps.store.updateRuns(projectId, (file) => {
      const state = file.state[id] ?? {};
      if (state.manual || this.isClaimed(state)) throw new ApiError(409, "automation_running", "Für diese Automatisierung läuft oder wartet schon ein Lauf");
      return { file: { ...file, state: { ...file.state, [id]: { ...state, manual: { at, by } } } }, result: undefined };
    });
    return { requestedAt: at };
  }

  private async clearTriggers(projectId: Id, id: Id): Promise<void> {
    await this.deps.store.updateRuns(projectId, (file) => {
      const state = file.state[id];
      if (!state) return { result: undefined };
      const { merges: _m, manual: _a, attempts: _t, ...rest } = state;
      return { file: { ...file, state: { ...file.state, [id]: rest } }, result: undefined };
    });
  }

  // ---- Auslöser ---------------------------------------------------------------------------------------

  /** Ein Merge auf main: merkt für alle eingeschalteten Automatisierungen mit dem Auslöser einen offenen Wunsch (Zähler, kein Doppelstart). Fehler gehen an den Aufrufer. */
  async noteMerge(projectId: Id): Promise<number> {
    if (!this.deps.enabled(projectId)) return 0;
    const targets = (await this.deps.store.definitions(projectId)).filter((a) => a.enabled && a.trigger.kind === "after-merge");
    if (targets.length === 0) return 0;
    const stamp = this.deps.now().toISOString();
    await this.deps.store.updateRuns(projectId, (file) => {
      const state = { ...file.state };
      for (const a of targets) {
        const own = state[a.id] ?? {};
        state[a.id] = { ...own, merges: { count: (own.merges?.count ?? 0) + 1, since: own.merges?.since ?? stamp } };
      }
      return { file: { ...file, state }, result: undefined };
    });
    return targets.length;
  }

  private isClaimed(state: TriggerState): boolean {
    if (!state.claimed) return false;
    const age = this.deps.now().getTime() - Date.parse(state.claimed.at);
    return Number.isNaN(age) || age < CLAIM_MAX_AGE_MS;
  }

  private waiting(state: TriggerState): boolean {
    if (state.attempts === undefined || state.attempts === 0 || state.lastAttemptAt === undefined) return false;
    return this.deps.now().getTime() - Date.parse(state.lastAttemptAt) < RETRY_DELAY_MS;
  }

  /** Warum ist die Automatisierung jetzt fällig (`undefined`: nicht fällig)? Nur lesend. */
  private dueTrigger(automation: Automation, state: TriggerState): RunTrigger | undefined {
    const now = this.deps.now().getTime();
    if (state.manual) return "manual";
    if (automation.trigger.kind === "after-merge") {
      const since = state.merges ? Date.parse(state.merges.since) : Number.NaN;
      return state.merges && state.merges.count > 0 && !(now - since >= PENDING_MERGE_MAX_AGE_MS) ? "after-merge" : undefined;
    }
    // Zeitplan: seit dem letzten abgearbeiteten Lauf (oder seit dem Einschalten) ein Intervall. Verpasste Intervalle (Betriebszeit
    // geschlossen, Server aus) häufen sich nicht an: Nach dem Öffnen gibt es höchstens einen Lauf.
    const base = Date.parse(state.lastRunAt ?? automation.enabledAt ?? automation.createdAt);
    if (Number.isNaN(base)) return undefined;
    return now - base >= INTERVAL_MS[automation.trigger.every] ? "schedule" : undefined;
  }

  // ---- Scheduler und Vergabe ---------------------------------------------------------------------------

  /** Scheduler (`AnalyzerSource`-Muster): was für das Projekt jetzt ansteht. Schreibt nichts. */
  async next(projectId: Id): Promise<AutomationJob | undefined> {
    if (!this.deps.enabled(projectId)) return undefined;
    const definitions = (await this.deps.store.definitions(projectId)).filter((a) => a.enabled);
    if (definitions.length === 0) return undefined;
    const { state } = await this.deps.store.runsFile(projectId);
    for (const automation of definitions) {
      const own = state[automation.id] ?? {};
      if (this.isClaimed(own) || this.waiting(own)) continue;
      const trigger = this.dueTrigger(automation, own);
      if (trigger) return { kind: "automation", automationId: automation.id, trigger };
    }
    return undefined;
  }

  systemTask(tx: StorageProvider, project: Pick<Project, "id">): Promise<Task> {
    return this.deps.systemTask(tx, project);
  }

  /** Ist der Lauf noch gewollt (Einstellung an, Automatisierung da und eingeschaltet)? Sonst verwirft ihn die Vergabe. */
  async stillWanted(projectId: Id, automationId: Id): Promise<boolean> {
    if (!this.deps.enabled(projectId)) return false;
    return (await this.deps.store.definitions(projectId)).some((a) => a.id === automationId && a.enabled);
  }

  /** Was der Worker beim `claim` bekommt; `undefined`, wenn der Lauf nicht (mehr) möglich ist */
  async claimInfo(projectId: Id, job: AutomationJob): Promise<AutomationClaim | undefined> {
    if (!this.deps.enabled(projectId)) return undefined;
    const a = (await this.deps.store.definitions(projectId)).find((x) => x.id === job.automationId && x.enabled);
    if (!a || a.command.trim() === "") return undefined;
    return { automationId: a.id, name: a.name, type: a.type, trigger: job.trigger, command: a.command, timeoutMinutes: this.cap(projectId, a.timeoutMinutes), ref: "main" };
  }

  /** Der Job ist vergeben: kein zweiter Job für denselben Auslöser; der Wunsch bleibt bis zur erfolgreichen Übergabe */
  async markClaimed(projectId: Id, job: AutomationJob): Promise<void> {
    const at = this.deps.now().toISOString();
    await this.deps.store.updateRuns(projectId, (file) => {
      const own = file.state[job.automationId] ?? {};
      const { manual: _manual, ...rest } = own;
      return { file: { ...file, state: { ...file.state, [job.automationId]: { ...rest, lastAttemptAt: at, claimed: { at, trigger: job.trigger, merges: own.merges?.count ?? 0 } } } }, result: undefined };
    });
  }

  // ---- Ergebnis ------------------------------------------------------------------------------------------

  /**
   * Nimmt die rohe Meldung des Workers an: prüfen, auswerten (Registry), gekürzt ablegen. Idempotent je Lauf-ID. Ein Auslöser gilt nur bei
   * Status `ok` als abgearbeitet; bei Fehler und „nicht ausgeführt“ bleibt er stehen und wird zeitbasiert wiederholt, höchstens `MAX_ATTEMPTS`-mal.
   * Wirft bei unbrauchbarer Meldung (der Aufrufer behandelt das wie einen gescheiterten Lauf).
   */
  async complete(input: { projectId: Id; runId: Id; automationId: Id; raw: unknown }): Promise<Evaluation | undefined> {
    const { projectId, runId, automationId } = input;
    const automation = (await this.deps.store.definitions(projectId)).find((a) => a.id === automationId);
    if (!automation) {
      this.deps.log.warn("Automatisierung: Ergebnis für eine gelöschte Automatisierung verworfen", { projectId, automationId });
      return undefined;
    }
    const parsed = rawResultSchema.safeParse(input.raw);
    if (!parsed.success) {
      await this.failed(projectId, automationId, "Der Worker hat kein brauchbares Ergebnis gemeldet");
      return undefined;
    }
    const type = AUTOMATION_TYPES[automation.type] as AutomationType;
    const evaluation = type.evaluate(parsed.data, { redact: this.deps.redact, format: automation.format });
    // Wiederholung derselben Meldung: nichts noch einmal tun (keine zweiten Tickets, Kommentare oder Audit-Einträge)
    if ((await this.deps.store.runsFile(projectId)).runs.some((r) => r.id === runId)) return evaluation;
    let tickets: TicketResult | undefined;
    if (evaluation.status === "ok" && evaluation.findings !== undefined) {
      try {
        tickets = this.deps.tickets && this.deps.auditSettings
          ? await this.deps.tickets.apply({ projectId, automation: { id: automation.id, name: automation.name }, runId, findings: evaluation.findings, dropped: evaluation.dropped ?? 0, settings: this.deps.auditSettings(projectId) })
          : { ...EMPTY_TICKET_RESULT, notes: ["Tickets sind nicht verdrahtet; die Befunde stehen nur im Lauf-Protokoll"] };
      } catch (error) {
        // Fehler gehen an den Aufrufer; der Auslöser bleibt stehen (zeitbasierte Wiederholung). Schon angelegte Tickets bleiben zugeordnet.
        await this.failed(projectId, automationId, "Tickets konnten nicht angelegt werden");
        throw error;
      }
    }
    const finishedAt = this.deps.now().toISOString();
    const { findings: found, dropped: _dropped, ...stored0 } = evaluation;
    const audit = found === undefined ? {} : this.auditFields(found, tickets);
    const stored = await this.deps.store.updateRuns(projectId, (file) => {
      if (file.runs.some((r) => r.id === runId)) return { result: false }; // Wiederholung: kein zweiter Eintrag, kein zweites Zählen
      const own = file.state[automationId] ?? {};
      const trigger = own.claimed?.trigger ?? "manual";
      const run: AutomationRun = { id: runId, automationId, trigger, ...stored0, ...audit, finishedAt };
      const { claimed, ...rest } = own;
      let next: TriggerState;
      if (evaluation.status === "ok") {
        const left = (own.merges?.count ?? 0) - (claimed?.merges ?? 0);
        const { merges: _merges, attempts: _attempts, ...clean } = rest;
        next = { ...clean, lastRunAt: finishedAt, ...(left > 0 ? { merges: { count: left, since: finishedAt } } : {}) };
      } else {
        const attempts = (own.attempts ?? 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
          const { merges: _merges, ...clean } = rest;
          next = { ...clean, lastRunAt: finishedAt, attempts: 0 };
        } else {
          next = { ...rest, attempts };
        }
      }
      return { file: { runs: [...file.runs, run], state: { ...file.state, [automationId]: next } }, result: true };
    });
    if (stored) {
      await this.deps.audit.record({
        actor: SYSTEM_AUDIT_ACTOR,
        action: "automation.result",
        projectId,
        target: { type: "automation", id: automationId },
        result: evaluation.status === "ok" ? "ok" : "failed",
        detail: `name=${shortCommand(automation.name, this.deps.redact, 60)}; type=${automation.type}; status=${evaluation.status}; exit=${evaluation.exitCode ?? "-"}; ms=${evaluation.durationMs}`,
      });
      if (tickets && (tickets.created > 0 || tickets.updated > 0 || tickets.resolved > 0)) {
        // Nur Zahlen, nie Titel oder Text; `ticket.create` schreibt die Hülle des Trackers selbst
        await this.deps.audit.record({
          actor: SYSTEM_AUDIT_ACTOR,
          action: "automation.tickets",
          projectId,
          target: { type: "automation", id: automationId },
          result: "ok",
          detail: `findings=${found?.length ?? 0}; created=${tickets.created}; updated=${tickets.updated}; resolved=${tickets.resolved}; overCap=${tickets.overCap}; belowMin=${tickets.belowMin}`,
        });
      }
    }
    return evaluation;
  }

  /** Zahlen und gekürzte Liste für den Lauf (Baustein B) */
  private auditFields(found: readonly Finding[], tickets: TicketResult | undefined): Partial<AutomationRun> {
    const sorted = [...found].sort((a, b) => severityRank(b.severity) - severityRank(a.severity));
    return {
      findings: sorted.slice(0, MAX_RUN_FINDINGS),
      findingCounts: { total: found.length, bySeverity: countBySeverity(found) },
      ...(tickets
        ? {
            ticketsCreated: tickets.created,
            ticketsUpdated: tickets.updated,
            ticketsResolved: tickets.resolved,
            skipped: { overCap: tickets.overCap, belowMin: tickets.belowMin },
            ...(tickets.notes.length > 0 ? { notes: tickets.notes.slice(0, 10) } : {}),
          }
        : {}),
    };
  }

  /** Lauf gescheitert, überholt oder verworfen: der Auslöser bleibt stehen (zeitbasierte Wiederholung), nach `MAX_ATTEMPTS` Versuchen ist er abgearbeitet */
  async failed(projectId: Id, automationId: Id, reason?: string): Promise<void> {
    const at = this.deps.now().toISOString();
    await this.deps.store.updateRuns(projectId, (file) => {
      const own = file.state[automationId];
      if (!own) return { result: undefined };
      const { claimed: _claimed, ...rest } = own;
      const attempts = (own.attempts ?? 0) + 1;
      const next: TriggerState = attempts >= MAX_ATTEMPTS ? (({ merges: _m, ...clean }) => ({ ...clean, lastRunAt: at, attempts: 0 }))(rest) : { ...rest, attempts, lastAttemptAt: own.lastAttemptAt ?? at };
      return { file: { ...file, state: { ...file.state, [automationId]: next } }, result: undefined };
    });
    await this.deps.audit.record({
      actor: SYSTEM_AUDIT_ACTOR,
      action: "automation.failed",
      projectId,
      target: { type: "automation", id: automationId },
      result: "failed",
      detail: reason === undefined ? "" : shortCommand(reason, this.deps.redact, 160),
    });
  }

  /** Der Job wurde verworfen, weil er nicht mehr gewollt ist (Einstellung aus, Automatisierung gelöscht): nur die Vergabe aufheben, nicht zählen */
  async released(projectId: Id, automationId: Id): Promise<void> {
    await this.deps.store.updateRuns(projectId, (file) => {
      const own = file.state[automationId];
      if (!own?.claimed) return { result: undefined };
      const { claimed: _claimed, ...rest } = own;
      return { file: { ...file, state: { ...file.state, [automationId]: rest } }, result: undefined };
    });
  }
}
