import { createReadStream, createWriteStream } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import type { Id, Logger, Plan, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import type { Actor, AuthService } from "../auth.js";
import type { CiRepair } from "../ci-repair.js";
import type { DependencyIgnoreLog } from "../dependency-ignore-log.js";
import { ApiError } from "../errors.js";
import type { Clarifications } from "../clarifications.js";
import type { Intake, TaskIntakeExport } from "../intake.js";
import type { PatchStore } from "../patch-store.js";
import type { PluginAdmin } from "../plugin-admin.js";
import type { RunUsage } from "../run-usage.js";
import type { ReviewAgent } from "../review-agent.js";
import type { ReviewFeedbackIntake } from "../review-feedback.js";
import type { RunHistory } from "../run-history.js";
import { AGENT_ROLE_IDS, clampStored, defaultEntrySchema, isSubagentRole, projectAgentSchema, type AgentDefault, type AgentRoleId, type ProjectAgent } from "../agents.js";
import type { AgentStore } from "../agents.js";
import type { McpStore } from "../mcp-servers.js";
import type { ReposStore } from "../project-repos.js";
import type { NotificationStore } from "../notification-store.js";
import { GLOBAL_SCOPE } from "../secrets-vault.js";
import type { SkillStore } from "../skill-collection.js";
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, treeHash, validateSkillTree, fileHash, type SkillFile } from "../skill-validate.js";
import type { SettingsService } from "../settings.js";
import {
  EXPORT_FORMAT,
  EXPORT_VERSION,
  IMPORT_ID,
  MAX_EXPORT_BYTES,
  MAX_IMPORT_UNPACKED_BYTES,
  exportFileSchema,
  type ExportedSkill,
  type ExportFile,
  type ImportDecisions,
  type ImportRequest,
} from "./format.js";

/** Wie lange eine hochgeladene Datei auf die Entscheidung wartet. */
export const IMPORT_TTL_MS = 30 * 60_000;
const SWEEP_MS = 60_000;
const INTERRUPTED = "beim Umzug unterbrochen";
const MAX_LISTED = 200;

type ExportedProject = ExportFile["projects"][number];
type ExportedTask = NonNullable<ExportedProject["tasks"]>[number];

// ---------------------------------------------------------------------------
// Ergebnisse
// ---------------------------------------------------------------------------

export interface PreviewProject {
  /** ID in der Datei (darauf beziehen sich die Entscheidungen) */
  id: string;
  name: string;
  repoUrl: string;
  /** `new`: gibt es nicht; `existing`: gleiches Repo (oder gleiche ID mit gleichem Repo) vorhanden; `conflict`: gleiche ID, anderes Repo */
  state: "new" | "existing" | "conflict";
  existingId?: string;
  /** Aufgaben, Pläne und Läufe in der Datei; `newTasks`: davon mit einer ID, die es noch nicht gibt */
  tasks: number;
  newTasks: number;
  plans: number;
  runs: number;
  eventLines: number;
  patches: number;
  settings: number;
  /** Plugins des Projekts, die auf diesem Server nicht geladen sind */
  missingPlugins: string[];
}

export interface PreviewUser {
  id: string;
  displayName: string;
  role: string;
  state: "new" | "existing" | "conflict";
  /** Rolle der Datei weicht von der vorhandenen ab (nur bei `existing`) */
  roleDiffers: boolean;
}

export interface PreviewPlugin {
  name: string;
  loaded: boolean;
  state: "new" | "same" | "different";
  /** Schlüssel (nie Werte), die sich unterscheiden */
  differingKeys: string[];
}

export interface ImportPreview {
  importId: string;
  /** Bis dahin gilt `importId` (ISO) */
  expiresAt: string;
  file: { exportedAt: string; quineVersion: string; included: string[]; packedBytes: number };
  projects: PreviewProject[];
  users?: { items: PreviewUser[]; authActive: boolean };
  global?: { differences: { key: string; file: string | number | boolean; current: string | number | boolean | null }[]; onlyHere: string[] };
  plugins?: PreviewPlugin[];
  /** Skills der Sammlung in der Datei (Entscheidung 0036 D) */
  skills?: PreviewSkill[];
  warnings: string[];
}

export interface PreviewSkill {
  name: string;
  stand: string;
  /** neu | gleicher Stand (wird übersprungen) | abweichend (würde ein neuer Stand) | ungültig (Prüfung scheitert, nicht übernehmbar) */
  status: "new" | "same" | "differs" | "invalid";
  files: number;
  bytes: number;
  source: string;
  /** Bei `invalid` der Grund */
  problem?: string;
}

export interface ImportCounts {
  projects: number;
  tasks: number;
  plans: number;
  runs: number;
  patches: number;
  eventLines: number;
  users: number;
  usersRoleChanged: number;
  projectSettings: number;
  global: boolean;
  plugins: number;
  /** Neu übernommene Stände der Skill-Sammlung */
  skills: number;
  /** Aufgaben und Läufe, die als unterbrochen (`failed`) angekommen sind */
  interruptedTasks: number;
  interruptedRuns: number;
}

export interface SkippedEntry {
  kind: "project" | "task" | "plan" | "run" | "user" | "plugin" | "agent" | "mcp-server" | "notification-target" | "skill";
  id: string;
  reason: string;
}

export interface ImportReport {
  imported: ImportCounts;
  /** Die ersten Einträge; die Gesamtzahl steht in `skippedTotal` */
  skipped: SkippedEntry[];
  skippedTotal: number;
  warnings: string[];
  /** Ein Schritt nach dem Commit ist gescheitert: Die Datenbank ist übernommen, die Datei bleibt bis zum Ablauf für einen weiteren Versuch */
  filesIncomplete: boolean;
}

export interface ImportDeps {
  storage: StorageProvider;
  settings: Pick<SettingsService, "exportValues" | "importValues">;
  /** Agenten (Entscheidung 0036); fehlt = Agenten der Datei werden nicht übernommen */
  agents?: Pick<AgentStore, "setDefaults" | "setProjectAgents">;
  /** Externe MCP-Server (Entscheidung 0037); fehlt = Server der Datei werden nicht übernommen */
  mcp?: Pick<McpStore, "importServers">;
  /** Weitere Repos je Projekt (Entscheidung 0039); fehlt = Repos der Datei werden nicht übernommen */
  repos?: Pick<ReposStore, "importRepos">;
  /** Benachrichtigungsziele; fehlt = Ziele der Datei werden nicht übernommen */
  notifications?: Pick<NotificationStore, "importTargets">;
  /** Skill-Sammlung (Entscheidung 0036 D); fehlt = Skills der Datei werden nicht übernommen */
  skills?: Pick<SkillStore, "add" | "has" | "ref">;
  plugins: Pick<PluginAdmin, "exportConfigs" | "importConfigs">;
  history: Pick<RunHistory, "importLines">;
  patches: Pick<PatchStore, "import">;
  intake: Pick<Intake, "importState">;
  ci: Pick<CiRepair, "importState">;
  /** Verlauf des Ignorierens von Abhängigkeiten (Entscheidung 0028) */
  ignoreLog?: Pick<DependencyIgnoreLog, "importState">;
  review: Pick<ReviewFeedbackIntake, "importState">;
  reviewAgent: Pick<ReviewAgent, "importState">;
  /** Kosten je Lauf (Entscheidung 0035); ohne: wird nicht übernommen */
  runUsage?: Pick<RunUsage, "importState">;
  /** Verlauf der Klärung (Entscheidung 0034); ohne: wird nicht übernommen */
  clarifications?: Pick<Clarifications, "importState">;
  /** Nur mit auth-Plugin */
  auth?: Pick<AuthService, "importUsers" | "endSessionsOf"> | undefined;
  /** Ist das Plugin geladen? */
  hasPlugin: (name: string) => boolean;
  dataDir: string;
  log: Logger;
  now: () => Date;
  /** Nur für Tests */
  maxBytes?: number;
  maxUnpackedBytes?: number;
  ttlMs?: number;
}

class TooLarge extends Error {
  constructor(readonly what: "packed" | "unpacked") {
    super(what);
  }
}

// ---------------------------------------------------------------------------
// Hilfen
// ---------------------------------------------------------------------------

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);

/** Gleiches Repo? Wie `githubRepoOf` im CLI (owner/name bei GitHub, ohne `.git` und Schrägstrich, Groß-/Kleinschreibung egal), sonst die bereinigte Adresse. */
export function repoKey(url: string): string {
  const m = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  if (m) return `github:${m[1]}/${m[2]}`.toLowerCase();
  return url.trim().replace(/\/+$/, "").replace(/\.git$/i, "").toLowerCase();
}

/** Schlüssel sortiert, `undefined` und `null` entfallen: zum Vergleich von Objekten aus Datei und Datenbank. */
export function canonical(value: unknown): string {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v as Record<string, unknown>)
          .filter(([, x]) => x !== undefined && x !== null)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, x]) => [k, norm(x)]),
      );
    }
    return v;
  };
  return JSON.stringify(norm(value));
}

const TASK_INTERRUPTED: ReadonlySet<string> = new Set(["planning", "running"]);
const RUN_INTERRUPTED: ReadonlySet<string> = new Set(["queued", "running", "limit-paused"]);

const asInterruptedTask = (t: Task): Task => (TASK_INTERRUPTED.has(t.status) ? { ...t, status: "failed" } : t);
const asInterruptedRun = (r: Run): Run => (RUN_INTERRUPTED.has(r.status) ? { ...r, status: "failed", summary: INTERRUPTED } : r);

/** Gleich, wenn die vorhandene Zeile der Datei entspricht, so wie sie angekommen wäre (unterbrochene Arbeit eingerechnet). */
function same<T>(existing: T, incoming: T, asArrived: (v: T) => T): boolean {
  const have = canonical(existing);
  return have === canonical(incoming) || have === canonical(asArrived(incoming));
}

const base64Bytes = (data: string): Buffer => Buffer.from(data, "base64");

/** Kleiner Zähler über die Größe eines Stroms; wirft `TooLarge`, sobald `max` überschritten ist. */
function counter(max: number, what: "packed" | "unpacked", onBytes?: (n: number) => void): Transform {
  let total = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      total += chunk.length;
      onBytes?.(total);
      if (total > max) cb(new TooLarge(what));
      else cb(null, chunk);
    },
  });
}

interface Upload {
  path: string;
  expiresAt: number;
  packedBytes: number;
}

/** Was nach dem Commit in Dateien zu schreiben ist (nur für tatsächlich übernommene Einträge). */
interface FilePlan {
  events: { runId: Id; lines: unknown[] }[];
  patches: { runId: Id; data: string }[];
  intake: { since: Record<Id, string>; tasks: Record<Id, TaskIntakeExport> };
  ci: Record<Id, NonNullable<ExportedTask["state"]["ci"]>>;
  ignored: Record<Id, NonNullable<ExportedTask["state"]["ignoredLog"]>>;
  reviews: Record<Id, NonNullable<ExportedTask["state"]["reviews"]>>;
  reviewAgent: Record<Id, NonNullable<ExportedTask["state"]["reviewAgent"]>>;
  runUsage: Record<Id, NonNullable<ExportedTask["state"]["runUsage"]>>;
  clarifications: Record<Id, NonNullable<ExportedTask["state"]["clarifications"]>>;
  settings: Record<Id, Record<string, string | number | boolean>>;
  /** Agenten je Projekt (nur geprüfte Einträge) */
  agents: Record<Id, ProjectAgent[]>;
  /** Rohe MCP-Server je Projekt; geprüft wird erst beim Schreiben */
  mcp: Record<Id, unknown[]>;
  repos: Record<Id, { repoUrl: string; list: unknown[] }>;
  /** Rohe Benachrichtigungsziele je Projekt; geprüft wird erst beim Schreiben */
  notifications: Record<Id, unknown[]>;
}

const emptyCounts = (): ImportCounts => ({
  projects: 0,
  tasks: 0,
  plans: 0,
  runs: 0,
  patches: 0,
  eventLines: 0,
  users: 0,
  usersRoleChanged: 0,
  projectSettings: 0,
  global: false,
  plugins: 0,
  skills: 0,
  interruptedTasks: 0,
  interruptedRuns: 0,
});

type Classified = { kind: "new" } | { kind: "existing"; target: Project } | { kind: "conflict"; other: Project };

/** Projekt der Datei gegen die vorhandenen: gleiche ID mit gleichem Repo oder gleiches Repo = vorhanden; gleiche ID mit anderem Repo = Kollision. */
function classify(file: Project, targets: readonly Project[]): Classified {
  const byId = targets.find((p) => p.id === file.id);
  if (byId) return repoKey(byId.repoUrl) === repoKey(file.repoUrl) ? { kind: "existing", target: byId } : { kind: "conflict", other: byId };
  const byRepo = targets.find((p) => repoKey(p.repoUrl) === repoKey(file.repoUrl));
  return byRepo ? { kind: "existing", target: byRepo } : { kind: "new" };
}

/**
 * Import (Entscheidung 0024, Teil Import). Zwei Schritte:
 *  1. `preview`: Die Datei kommt roh (gzip) als Strom, wird in `<dataDir>/imports/` abgelegt (0600), entpackt gelesen (mit
 *     Grenzen: 200 MB gepackt, 400 MB entpackt) und gegen das Format geprüft. Geschrieben wird sonst nichts.
 *  2. `apply`: Entscheidungen je Eintrag. Die Datenbank wird in einer Transaktion geschrieben, danach die Dateien (Lauf-Ereignisse,
 *     Patches, Zustand, Einstellungen, plugins.json) über die Schreibwege der Dienste. Vorhandene Aufgaben ändern sich nie.
 * Die Datei bleibt 30 Minuten; es läuft höchstens ein Upload oder Import zugleich.
 */
export class ImportService {
  private readonly dir: string;
  private readonly uploads = new Map<string, Upload>();
  private busy = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: ImportDeps) {
    this.dir = join(deps.dataDir, "imports");
  }

  private get maxBytes(): number {
    return this.deps.maxBytes ?? MAX_EXPORT_BYTES;
  }
  private get maxUnpacked(): number {
    return this.deps.maxUnpackedBytes ?? MAX_IMPORT_UNPACKED_BYTES;
  }
  private get ttl(): number {
    return this.deps.ttlMs ?? IMPORT_TTL_MS;
  }

  /** Beim Start: Alles in `imports/` ist verwaist (der Speicher ist leer) und wird gelöscht; danach läuft das Aufräumen regelmäßig. */
  async cleanup(): Promise<void> {
    this.uploads.clear();
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
    this.timer ??= setInterval(() => void this.sweep(), SWEEP_MS);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Löscht abgelaufene Uploads und Dateien ohne Eintrag (nicht, solange ein Upload läuft: seine Datei hat noch keinen Eintrag). */
  async sweep(): Promise<void> {
    const now = this.deps.now().getTime();
    for (const [id, up] of this.uploads) {
      if (up.expiresAt <= now) await this.drop(id);
    }
    if (this.busy) return;
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const known = new Set([...this.uploads.keys()].map((id) => `${id}.json.gz`));
    for (const name of names) if (!known.has(name)) await rm(join(this.dir, name), { force: true }).catch(() => undefined);
  }

  private async drop(id: string): Promise<void> {
    const up = this.uploads.get(id);
    this.uploads.delete(id);
    if (up) await rm(up.path, { force: true }).catch(() => undefined);
  }

  private claim(): void {
    if (this.busy) throw new ApiError(409, "import_running", "Es läuft schon ein Import; bitte warten, bis er fertig ist");
    this.busy = true;
  }

  // ---- Schritt 1: Hochladen und Vorschau -----------------------------------------------------

  /**
   * `body`: die rohe gzip-Datei als Strom (kein multipart); `declaredLength`: Content-Length, falls angegeben. Die Größe wird
   * beim Schreiben gezählt, die Angabe des Clients zählt nur als erste Prüfung.
   */
  async preview(body: Readable | undefined, declaredLength: number | undefined, actor: Pick<Actor, "id">): Promise<ImportPreview> {
    this.claim();
    let path: string | undefined;
    try {
      const max = this.maxBytes;
      if (declaredLength !== undefined && Number.isFinite(declaredLength) && declaredLength > max) throw this.tooLarge("packed");
      if (!body) throw new ApiError(400, "empty_upload", "Der Upload ist leer: Es fehlt die Exportdatei im Body");
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      const id = randomBytes(16).toString("hex");
      path = join(this.dir, `${id}.json.gz`);
      let received = 0;
      try {
        await pipeline(body, counter(max, "packed", (n) => (received = n)), createWriteStream(path, { flags: "wx", mode: 0o600 }));
      } catch (error) {
        if (error instanceof TooLarge) throw this.tooLarge("packed");
        throw new ApiError(400, "upload_failed", "Der Upload wurde abgebrochen oder ist unvollständig");
      }
      if (received === 0) throw new ApiError(400, "empty_upload", "Der Upload ist leer: Es fehlt die Exportdatei im Body");
      const file = await this.load(path);
      const expiresAt = this.deps.now().getTime() + this.ttl;
      const result = await this.buildPreview(file, id, received, expiresAt);
      for (const old of [...this.uploads.keys()]) await this.drop(old); // höchstens eine Datei zugleich
      this.uploads.set(id, { path, expiresAt, packedBytes: received });
      path = undefined; // bleibt liegen
      this.deps.log.info("Import-Vorschau erstellt", {
        von: actor.id,
        bereiche: file.included,
        projekte: file.projects.length,
        aufgaben: file.projects.reduce((n, p) => n + (p.tasks?.length ?? 0), 0),
        benutzer: file.users?.length ?? 0,
        gepackteBytes: received,
      });
      return result;
    } catch (error) {
      if (path !== undefined) await rm(path, { force: true }).catch(() => undefined);
      if (error instanceof ApiError) this.deps.log.info("Import-Vorschau abgelehnt", { von: actor.id, code: error.code });
      throw error;
    } finally {
      this.busy = false;
    }
  }

  private tooLarge(what: "packed" | "unpacked"): ApiError {
    const mb = Math.round((what === "packed" ? this.maxBytes : this.maxUnpacked) / (1024 * 1024));
    return new ApiError(
      413,
      "import_too_large",
      `Die Datei ist größer als ${mb} MB (${what === "packed" ? "gepackt" : "entpackt"}). Auf der Quelle ohne Lauf-Ereignisse erneut exportieren.`,
    );
  }

  /** Entpackt die Datei als Strom (mit Grenze), parst und prüft sie. Fehler sind `ApiError` (400, 413, 422); die Datei bleibt dem Aufrufer. */
  private async load(path: string): Promise<ExportFile> {
    const chunks: Buffer[] = [];
    try {
      await pipeline(createReadStream(path), createGunzip(), counter(this.maxUnpacked, "unpacked"), async (source: AsyncIterable<Buffer>) => {
        for await (const chunk of source) chunks.push(chunk);
      });
    } catch (error) {
      if (error instanceof TooLarge) throw this.tooLarge("unpacked");
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw this.expired();
      throw new ApiError(400, "invalid_gzip", "Die Datei ist keine gültige gzip-Datei (oder beschädigt). Erwartet wird eine Exportdatei quine-export-….json.gz");
    }
    let raw: unknown;
    try {
      raw = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new ApiError(400, "invalid_json", "Die Datei enthält kein gültiges JSON");
    }
    chunks.length = 0;
    const head = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    if (head["format"] !== EXPORT_FORMAT) {
      throw new ApiError(422, "invalid_format", `Keine Quine-Exportdatei (format muss "${EXPORT_FORMAT}" sein)`);
    }
    if (head["version"] !== EXPORT_VERSION) {
      throw new ApiError(
        422,
        "unsupported_version",
        `Unbekannte Version ${JSON.stringify(head["version"])} der Exportdatei: Diese Quine-Version versteht nur Version ${EXPORT_VERSION}`,
      );
    }
    const parsed = exportFileSchema.safeParse(raw);
    if (!parsed.success) {
      const details = parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`);
      throw new ApiError(422, "invalid_export", `Die Exportdatei ist beschädigt oder unvollständig: ${details[0] ?? "ungültig"}`, details);
    }
    return parsed.data;
  }

  private expired(): ApiError {
    return new ApiError(404, "import_expired", "Die Importdatei ist abgelaufen oder unbekannt, bitte erneut hochladen");
  }

  /** Eintrag zur `importId`, sonst 404; abgelaufene Dateien werden dabei gelöscht. */
  private lookup(importId: string): Upload {
    const up = IMPORT_ID.test(importId) ? this.uploads.get(importId) : undefined;
    if (!up) throw this.expired();
    if (up.expiresAt <= this.deps.now().getTime()) {
      void this.drop(importId);
      throw this.expired();
    }
    return up;
  }

  private async buildPreview(file: ExportFile, importId: string, packedBytes: number, expiresAt: number): Promise<ImportPreview> {
    const { deps } = this;
    const warnings: string[] = [];
    const targets = await deps.storage.projects.list();
    const projects: PreviewProject[] = [];
    const missing = new Set<string>();
    let tracker = false;
    for (const p of file.projects) {
      const c = classify(p.project, targets);
      let newTasks = 0;
      for (const t of p.tasks ?? []) if (!(await deps.storage.tasks.get(t.task.id))) newTasks++;
      const plugins = [p.project.scmPlugin, ...(p.project.trackerPlugin === undefined ? [] : [p.project.trackerPlugin])].filter((n) => !deps.hasPlugin(n));
      for (const n of plugins) missing.add(n);
      if (p.project.trackerPlugin !== undefined) tracker = true;
      projects.push({
        id: p.project.id,
        name: p.project.name,
        repoUrl: p.project.repoUrl,
        state: c.kind,
        ...(c.kind === "existing" ? { existingId: c.target.id } : {}),
        tasks: p.tasks?.length ?? 0,
        newTasks,
        plans: (p.tasks ?? []).reduce((n, t) => n + t.plans.length, 0),
        runs: (p.tasks ?? []).reduce((n, t) => n + t.runs.length, 0),
        eventLines: (p.tasks ?? []).reduce((n, t) => n + (t.events ?? []).reduce((m, e) => m + e.lines.length, 0), 0),
        patches: (p.tasks ?? []).reduce((n, t) => n + (t.patches?.length ?? 0), 0),
        settings: Object.keys(p.settings).length,
        missingPlugins: plugins,
      });
      if (c.kind === "conflict") warnings.push(`Projekt ${p.project.name}: Die ID gibt es hier schon für ein anderes Repo; das Projekt wird übersprungen`);
    }
    if (missing.size > 0) {
      warnings.push(`Plugins fehlen auf diesem Server: ${[...missing].sort().join(", ")}. Die Projekte werden übernommen, laufen aber erst, wenn die Plugins geladen sind.`);
    }
    if (tracker) {
      warnings.push(
        "Doppelte Ticket-Annahme: Laufen Quelle und Ziel gleichzeitig mit demselben Ticketsystem, nehmen beide dieselben Tickets an. Quelle danach stoppen oder dort die Ticket-Annahme abschalten (QUINE_INTAKE_POLL_MS=0).",
      );
    }
    const result: ImportPreview = {
      importId,
      expiresAt: new Date(expiresAt).toISOString(),
      file: { exportedAt: file.exportedAt, quineVersion: file.source.quineVersion, included: [...file.included], packedBytes },
      projects,
      warnings,
    };
    if (file.users !== undefined) result.users = await this.previewUsers(file, warnings);
    if (file.global !== undefined) {
      const current = (await deps.settings.exportValues()).global;
      const differences = Object.entries(file.global.settings)
        .filter(([key, value]) => current[key] !== value)
        .map(([key, value]) => ({ key, file: value, current: current[key] ?? null }));
      result.global = { differences, onlyHere: Object.keys(current).filter((k) => file.global?.settings[k] === undefined).sort() };
    }
    if (file.global?.skills !== undefined) result.skills = file.global.skills.map((k) => this.previewSkill(k));
    if (file.plugins !== undefined) {
      const current = deps.plugins.exportConfigs();
      result.plugins = Object.entries(file.plugins).map(([name, config]) => {
        const own = current[name];
        const keys = own === undefined ? Object.keys(config) : [...new Set([...Object.keys(config), ...Object.keys(own)])].filter((k) => canonical(config[k]) !== canonical(own[k]));
        return { name, loaded: deps.hasPlugin(name), state: own === undefined ? "new" : keys.length === 0 ? "same" : "different", differingKeys: keys.sort() };
      });
    }
    return result;
  }

  private async previewUsers(file: ExportFile, warnings: string[]): Promise<NonNullable<ImportPreview["users"]>> {
    const auth = this.deps.auth;
    const users = file.users ?? [];
    const items: PreviewUser[] = [];
    const store = this.deps.storage.auth;
    for (const u of users) {
      const owners = new Set<string>();
      let existing: { role: string } | undefined;
      let idTaken = false;
      if (store) {
        for (const i of u.identities) {
          const found = await store.findIdentity(i.provider, i.subject);
          if (found) owners.add(found.userId);
        }
        existing = owners.size === 1 ? await store.users.get([...owners][0] as string) : undefined;
        idTaken = owners.size === 0 && (await store.users.get(u.id)) !== undefined;
      }
      const conflict = owners.size > 1 || idTaken;
      items.push({
        id: u.id,
        displayName: u.displayName,
        role: u.role,
        state: conflict ? "conflict" : existing ? "existing" : "new",
        roleDiffers: existing !== undefined && existing.role !== u.role,
      });
    }
    if (users.some((u) => u.identities.some((i) => /local/i.test(i.provider)))) {
      warnings.push("Benutzer von auth-local kommen ohne Passwort an: Ein Admin muss es zurücksetzen (Entscheidung 0023).");
    }
    if (!auth && users.length > 0) warnings.push("Hier ist kein auth-Plugin aktiv: Die Benutzer der Datei werden nicht übernommen.");
    if (users.some((u) => u.role === "member")) {
      warnings.push("Importierte Mitglieder (member) bleiben Mitglieder: Die einmalige Übernahme member → maintainer (Entscheidung 0038) läuft nicht noch einmal. Pläne freigeben darf erst ein Maintainer.");
    }
    return { items, authActive: auth !== undefined };
  }

  // ---- Schritt 2: Anwenden -------------------------------------------------------------------

  async apply(request: ImportRequest, actor: Pick<Actor, "id">): Promise<ImportReport> {
    const up = this.lookup(request.importId);
    this.claim();
    try {
      const file = await this.load(up.path).catch(async (error: unknown) => {
        if (error instanceof ApiError) await this.drop(request.importId); // endgültig unbrauchbar
        throw error;
      });
      await this.checkDecisions(file, request.decisions);
      const report = await this.applyFile(file, request.decisions, actor);
      if (!report.filesIncomplete) await this.drop(request.importId);
      return report;
    } finally {
      this.busy = false;
    }
  }

  /** Entscheidungen gegen die Datei: Unbekanntes und Unzulässiges → 422, noch bevor etwas geschrieben wird. */
  private async checkDecisions(file: ExportFile, decisions: ImportDecisions): Promise<void> {
    const problems: string[] = [];
    const targets = await this.deps.storage.projects.list();
    const projects = new Map(file.projects.map((p) => [p.project.id, p]));
    for (const [id, decision] of Object.entries(decisions.projects)) {
      const p = projects.get(id);
      if (!p) {
        problems.push(`projects.${id}: Das Projekt gibt es in der Datei nicht`);
        continue;
      }
      const c = classify(p.project, targets);
      if (decision === "einstellungen-ueberschreiben" && c.kind === "new") problems.push(`projects.${id}: Das Projekt ist neu; wählbar sind „übernehmen“ und „überspringen“`);
    }
    const users = new Set((file.users ?? []).map((u) => u.id));
    for (const id of Object.keys(decisions.users)) if (!users.has(id)) problems.push(`users.${id}: Den Benutzer gibt es in der Datei nicht`);
    if (decisions.global && file.global === undefined) problems.push("global: Die Datei enthält keine globalen Einstellungen");
    const inFile = new Set((file.global?.skills ?? []).map((k) => k.name));
    for (const [name, yes] of Object.entries(decisions.skills)) if (yes && !inFile.has(name)) problems.push(`skills.${name}: Den Skill gibt es in der Datei nicht`);
    if (decisions.plugins && file.plugins === undefined) problems.push("plugins: Die Datei enthält keine Plugin-Konfiguration");
    if (problems.length > 0) throw new ApiError(422, "invalid_decisions", `Ungültige Entscheidungen: ${problems[0]}`, problems);
  }

  private async applyFile(file: ExportFile, decisions: ImportDecisions, actor: Pick<Actor, "id">): Promise<ImportReport> {
    const { deps } = this;
    const counts = emptyCounts();
    const skipped: SkippedEntry[] = [];
    const warnings: string[] = [];
    const skip = (kind: SkippedEntry["kind"], id: string, reason: string): void => void skipped.push({ kind, id, reason });
    const plan: FilePlan = { events: [], patches: [], intake: { since: {}, tasks: {} }, ci: {}, ignored: {}, reviews: {}, reviewAgent: {}, runUsage: {}, clarifications: {}, settings: {}, agents: {}, mcp: {}, repos: {}, notifications: {} };
    let ended: string[] = [];
    let incomplete = false;
    const missing = new Set<string>();

    // --- Datenbank: eine Transaktion; Dateien erst danach.
    await deps.storage.transaction(async (tx) => {
      const targets = await tx.projects.list();
      // Pass 1: welche Projekte, welche Aufgaben kommen neu?
      const chosen: { p: ExportedProject; target: Project; isNew: boolean }[] = [];
      for (const p of file.projects) {
        const decision = decisions.projects[p.project.id] ?? "ueberspringen";
        const c = classify(p.project, targets);
        if (decision === "ueberspringen") {
          skip("project", p.project.id, "übersprungen (Entscheidung)");
          continue;
        }
        if (c.kind === "conflict") {
          skip("project", p.project.id, "ID-Kollision: Die ID gibt es hier schon für ein anderes Repo");
          continue;
        }
        chosen.push({ p, target: c.kind === "existing" ? c.target : p.project, isNew: c.kind === "new" });
      }
      const adopting = new Set<Id>();
      /** je Aufgabe der Datei: neu (`fresh`) oder schon vorhanden mit gleichem Inhalt (`same`); Kollisionen stehen hier nicht */
      const verdict = new Map<ExportedTask, "fresh" | "same">();
      for (const { p, target } of chosen) {
        for (const t of p.tasks ?? []) {
          const existing = await tx.tasks.get(t.task.id);
          if (!existing) {
            adopting.add(t.task.id);
            verdict.set(t, "fresh");
          } else if (existing.projectId === target.id && same(existing as Task, { ...(t.task as Task), projectId: target.id }, asInterruptedTask)) {
            verdict.set(t, "same"); // nur Dateien dürfen ergänzt werden (siehe importTask)
          } else {
            skip("task", t.task.id, "ID-Kollision: Die ID gibt es hier schon mit anderem Inhalt");
          }
        }
      }

      // Pass 2: schreiben.
      for (const { p, target, isNew } of chosen) {
        if (isNew) {
          await tx.projects.insert(p.project as Project);
          counts.projects++;
          for (const name of [p.project.scmPlugin, p.project.trackerPlugin]) if (name !== undefined && !deps.hasPlugin(name)) missing.add(name);
        }
        if (isNew || decisions.projects[p.project.id] === "einstellungen-ueberschreiben") {
          plan.settings[target.id] = p.settings;
          counts.projectSettings++;
          if (p.agents !== undefined) {
            // Gleiche Prüfung wie die API: ein ungültiger Eintrag (z. B. mit Token-Muster) wird nicht übernommen, die übrigen schon
            const valid: ProjectAgent[] = [];
            for (const entry of p.agents) {
              // Altwerte über der Obergrenze klemmen wie beim Laden; `subagents: on` gilt nur für erlaubte Rollen
              const clamped = clampStored(entry) as { role?: unknown; subagents?: unknown } | null;
              const fixed = clamped !== null && typeof clamped === "object" && clamped.subagents === "on" && !isSubagentRole(clamped.role) ? { ...clamped, subagents: "off" } : clamped;
              const parsed = projectAgentSchema.safeParse(fixed);
              if (parsed.success) valid.push(parsed.data);
              else skip("agent", String((entry as { id?: unknown }).id ?? "?").slice(0, 40), "Ungültiger Agent in der Datei");
            }
            if (valid.length > 0) plan.agents[target.id] = valid;
          }
          if (p.mcpServers !== undefined && p.mcpServers.length > 0) plan.mcp[target.id] = p.mcpServers;
          if (p.repos !== undefined && p.repos.length > 0) plan.repos[target.id] = { repoUrl: target.repoUrl, list: p.repos };
          if (p.notificationTargets !== undefined && p.notificationTargets.length > 0) plan.notifications[target.id] = p.notificationTargets;
        }
        if (isNew && p.intakeSince !== undefined) plan.intake.since[target.id] = p.intakeSince;
        for (const t of p.tasks ?? []) {
          const v = verdict.get(t);
          if (v === undefined) continue;
          await this.importTask(tx, t, target.id, v === "fresh", adopting, { counts, skip, plan });
        }
      }

      if (file.users !== undefined) {
        if (deps.auth && tx.auth) {
          const outcome = await deps.auth.importUsers(tx, file.users, decisions.users, actor);
          counts.users = outcome.created;
          counts.usersRoleChanged = outcome.roleChanged;
          ended = outcome.endedUsers;
          for (const s of outcome.skipped) {
            if (s.reason !== "nicht angelegt (Entscheidung)" || decisions.users[s.id]?.create === true) skip("user", s.id, s.reason);
          }
        } else if (Object.values(decisions.users).some((d) => d.create || d.role)) {
          warnings.push("Hier ist kein auth-Plugin aktiv: Benutzer wurden nicht übernommen.");
          for (const [id, d] of Object.entries(decisions.users)) if (d.create || d.role) skip("user", id, "kein auth-Plugin aktiv");
        }
      }
    });

    // --- Dateien: erst nach dem Commit. Ein Fehler hier lässt die Datenbank gültig und kommt als Warnung in den Bericht.
    const step = async (what: string, job: () => Promise<void>): Promise<void> => {
      try {
        await job();
      } catch (error) {
        warnings.push(`${what} konnte nicht geschrieben werden: ${firstLine(error instanceof Error ? error.message : String(error))}. Die Datenbank ist übernommen; die Datei bleibt bis zum Ablauf für einen weiteren Versuch.`);
        incomplete = true;
      }
    };
    for (const e of plan.events) {
      await step("Lauf-Ereignisse", async () => {
        if (await deps.history.importLines(e.runId, e.lines)) counts.eventLines += e.lines.length;
      });
    }
    for (const patch of plan.patches) {
      await step("Patch", async () => {
        const data = base64Bytes(patch.data);
        if (data.length === 0) return;
        if (await deps.patches.import(patch.runId, data)) counts.patches++;
      });
    }
    await step("Zustand der Ticket-Annahme (intake.json)", () => deps.intake.importState(plan.intake));
    await step("ci.json", () => deps.ci.importState(plan.ci));
    if (deps.ignoreLog) await step("ignored-dependencies.json", () => deps.ignoreLog?.importState(plan.ignored) ?? Promise.resolve());
    await step("reviews.json", () => deps.review.importState(plan.reviews));
    await step("review-agent.json", () => deps.reviewAgent.importState(plan.reviewAgent));
    if (deps.runUsage) await step("run-usage.json", () => deps.runUsage?.importState(plan.runUsage) ?? Promise.resolve());
    if (deps.clarifications) await step("clarifications.json", () => deps.clarifications?.importState(plan.clarifications) ?? Promise.resolve());
    const values = { projects: plan.settings, ...(decisions.global && file.global ? { global: file.global.settings, ...(file.global.workers ? { workers: file.global.workers } : {}) } : {}) };
    if (Object.keys(values.projects).length > 0 || "global" in values) {
      await step("settings.json", async () => {
        const { dropped } = await deps.settings.importValues(values);
        if (decisions.global && file.global) counts.global = true;
        if (dropped.length > 0) warnings.push(`Einstellungen, die diese Version nicht kennt oder nicht annimmt, wurden nicht übernommen (${dropped.length}): ${dropped.slice(0, 10).join(", ")}`);
      });
    }
    if (deps.agents && (Object.keys(plan.agents).length > 0 || (decisions.global && file.global?.agents !== undefined))) {
      const store = deps.agents;
      await step("agents.json", async () => {
        if (decisions.global && file.global?.agents !== undefined) {
          const defaults: Partial<Record<AgentRoleId, Partial<AgentDefault>>> = {};
          for (const [role, fields] of Object.entries(file.global.agents)) {
            const clamped = clampStored(fields) as { subagents?: unknown } | null;
            const fixed = clamped !== null && typeof clamped === "object" && clamped.subagents === "on" && !isSubagentRole(role) ? { ...clamped, subagents: "off" } : clamped;
            const parsed = defaultEntrySchema.partial().strict().safeParse(fixed);
            if ((AGENT_ROLE_IDS as readonly string[]).includes(role) && parsed.success) defaults[role as AgentRoleId] = parsed.data;
            else skip("agent", role, "Ungültiger Standard in der Datei");
          }
          await store.setDefaults(defaults);
        }
        for (const [projectId, list] of Object.entries(plan.agents)) await store.setProjectAgents(projectId, list);
      });
    }
    if (deps.mcp && Object.keys(plan.mcp).length > 0) {
      const store = deps.mcp;
      await step("mcp.json", async () => {
        for (const [projectId, list] of Object.entries(plan.mcp)) {
          const { skipped } = await store.importServers(projectId, list);
          for (const s of skipped) skip("mcp-server", s.id, "Ungültiger MCP-Server in der Datei");
        }
      });
    }
    if (deps.repos && Object.keys(plan.repos).length > 0) {
      const store = deps.repos;
      await step("repos.json", async () => {
        for (const [projectId, entry] of Object.entries(plan.repos)) {
          const { problems } = await store.importRepos({ id: projectId, repoUrl: entry.repoUrl }, entry.list);
          if (problems.length > 0) skip("project", projectId, `Weitere Repos nicht übernommen: ${problems.slice(0, 3).join("; ")}`);
        }
      });
    }
    const templates = decisions.global ? file.global?.notificationTemplates ?? [] : [];
    if (deps.notifications && (Object.keys(plan.notifications).length > 0 || templates.length > 0)) {
      const store = deps.notifications;
      await step("notifications.json", async () => {
        const scopes: [string, unknown[]][] = [...Object.entries(plan.notifications), ...(templates.length > 0 ? [[GLOBAL_SCOPE, templates] as [string, unknown[]]] : [])];
        for (const [scope, list] of scopes) {
          const { skipped, disabled } = await store.importTargets(scope, list);
          for (const s of skipped) skip("notification-target", s.id, "Ungültiges Benachrichtigungsziel in der Datei");
          for (const d of disabled) warnings.push(`Benachrichtigungsziel ${d.id}: Geheimnis fehlt (${d.missing.join(", ")}), Ziel ausgeschaltet`);
        }
      });
    }
    if (decisions.plugins && file.plugins) {
      await step("plugins.json", async () => {
        const result = deps.plugins.importConfigs(file.plugins ?? {});
        counts.plugins = result.applied.length;
        for (const s of result.skipped) skip("plugin", s.name, `Konfiguration nicht übernommen: ${s.reason}`);
      });
    }
    if (ended.length > 0) await deps.auth?.endSessionsOf(ended);
    await this.applySkills(file, decisions, actor, counts, skip, warnings);

    if (missing.size > 0) warnings.push(`Plugins fehlen auf diesem Server: ${[...missing].sort().join(", ")}. Die Projekte laufen erst, wenn sie geladen sind.`);
    if (counts.interruptedTasks + counts.interruptedRuns > 0) {
      warnings.push(`${counts.interruptedTasks} Aufgaben und ${counts.interruptedRuns} Läufe waren unterbrochen und stehen als „failed“ („${INTERRUPTED}“); „Erneut versuchen“ geht wie sonst.`);
    }
    if (file.users?.some((u) => u.identities.some((i) => /local/i.test(i.provider)))) {
      warnings.push("Benutzer von auth-local kommen ohne Passwort an: Ein Admin muss es zurücksetzen.");
    }
    if (plan.intake && Object.values(plan.intake.tasks).some((t) => t.outbox.length > 0)) {
      warnings.push("Noch offene Rückmeldungen an das Ticketsystem kommen mit und werden von dieser Instanz gesendet. Die Quelle sollte nicht mehr dieselben Tickets bearbeiten.");
    }
    const imported = counts;
    deps.log.info("Import durchgeführt", {
      von: actor.id,
      bereiche: file.included,
      uebernommen: imported,
      uebersprungen: skipped.length,
      warnungen: warnings.length,
    });
    if (incomplete) deps.log.warn("Import: Dateien konnten nicht vollständig geschrieben werden", { von: actor.id });
    return { imported, skipped: skipped.slice(0, MAX_LISTED), skippedTotal: skipped.length, warnings, filesIncomplete: incomplete };
  }

  /** Baut die Dateien eines Skills aus der Exportdatei und prüft Pfade, Hashes und die Regeln des Uploads; wirft bei jedem Fehler */
  private skillFiles(k: ExportedSkill): SkillFile[] {
    if (k.files.length > MAX_SKILL_FILES) throw new Error(`mehr als ${MAX_SKILL_FILES} Dateien`);
    let bytes = 0;
    const files: SkillFile[] = k.files.map((f) => {
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(f.dataBase64)) throw new Error(`${f.path}: ungültiges Base64`);
      const data = Buffer.from(f.dataBase64, "base64");
      bytes += data.length;
      if (bytes > MAX_SKILL_BYTES) throw new Error(`größer als ${MAX_SKILL_BYTES} Bytes`);
      if (fileHash(data) !== f.sha256) throw new Error(`${f.path}: Hash der Datei weicht ab`);
      return { path: f.path, data, mode: (f.mode & 0o111) !== 0 ? 0o755 : 0o644, kind: f.kind ?? "file" };
    });
    if (treeHash(files) !== k.hash) throw new Error("Hash des Skills weicht vom Inhalt ab");
    if (k.stand !== k.hash.slice(0, 16)) throw new Error("Stand passt nicht zum Hash");
    const check = validateSkillTree(files, { expectedName: k.name });
    if (!check.ok) throw new Error(check.errors.join("; "));
    return files;
  }

  private previewSkill(k: ExportedSkill): PreviewSkill {
    const base = { name: k.name, stand: k.stand, files: k.files.length, bytes: k.files.reduce((n, f) => n + Math.floor((f.dataBase64.length * 3) / 4), 0), source: k.source };
    try {
      this.skillFiles(k);
    } catch (error) {
      return { ...base, status: "invalid", problem: firstLine(error instanceof Error ? error.message : String(error)).slice(0, 300) };
    }
    const { skills } = this.deps;
    if (!skills || !skills.has(k.name)) return { ...base, status: "new" };
    return { ...base, status: skills.has(k.name, k.stand) ? "same" : "differs" };
  }

  /** Skills der Sammlung: nur mit Entscheidung, jeder einzeln geprüft; ein Fehler bricht den Rest nicht ab */
  private async applySkills(file: ExportFile, decisions: ImportDecisions, actor: Pick<Actor, "id">, counts: ImportCounts, skip: (kind: SkippedEntry["kind"], id: string, reason: string) => void, warnings: string[]): Promise<void> {
    const wanted = (file.global?.skills ?? []).filter((k) => decisions.skills[k.name] === true);
    if (wanted.length === 0) return;
    const { skills } = this.deps;
    if (!skills) {
      warnings.push("Die Skill-Sammlung ist hier nicht verfügbar: Skills wurden nicht übernommen.");
      for (const k of wanted) skip("skill", k.name, "Sammlung nicht verfügbar");
      return;
    }
    for (const k of wanted) {
      try {
        if (skills.has(k.name, k.stand)) continue; // gleicher Stand: nichts zu tun
        const files = this.skillFiles(k);
        const result = await skills.add(files, { source: "import", ...(k.git ? { git: k.git } : {}), by: actor.id });
        if (result.created) counts.skills++;
      } catch (error) {
        skip("skill", k.name, firstLine(error instanceof Error ? error.message : String(error)).slice(0, 300));
      }
    }
  }

  /**
   * Eine Aufgabe der Datei. `adopt`: neu (alles einfügen); sonst ist sie schon vorhanden und unverändert, dann wird nichts in der
   * Datenbank angefasst (nur die Dateien von Läufen, die es gibt, dürfen ergänzt werden, ohne Rückmeldungen).
   */
  private async importTask(
    tx: StorageProvider,
    t: ExportedTask,
    projectId: Id,
    adopt: boolean,
    adopting: ReadonlySet<Id>,
    out: { counts: ImportCounts; skip: (kind: SkippedEntry["kind"], id: string, reason: string) => void; plan: FilePlan },
  ): Promise<void> {
    const { counts, skip, plan } = out;
    const incoming: Task = { ...(t.task as Task), projectId };
    const arrived = asInterruptedTask(incoming);
    if (adopt) {
      // Abhängigkeiten, die es hier nicht gibt (nicht übernommen und nicht vorhanden), entfallen.
      const deps: Id[] = [];
      for (const d of arrived.dependsOn) if (adopting.has(d) || (await tx.tasks.get(d))) deps.push(d);
      const ignored = (arrived.ignoredDependencies ?? []).filter((d) => deps.includes(d));
      await tx.tasks.insert({ ...arrived, dependsOn: deps, ...(ignored.length > 0 ? { ignoredDependencies: ignored } : {}) });
      counts.tasks++;
      if (arrived.status !== incoming.status) counts.interruptedTasks++;
    }
    const adoptedRuns = new Set<Id>();
    for (const pl of t.plans) {
      if (!adopt) break;
      const existing = await tx.plans.get(pl.id);
      if (existing) {
        if (!same(existing as Plan, pl as Plan, (x) => x)) skip("plan", pl.id, "ID-Kollision: Die ID gibt es hier schon mit anderem Inhalt");
        continue;
      }
      await tx.plans.insert(pl as Plan);
      counts.plans++;
    }
    for (const r of t.runs) {
      const run = r as Run;
      const existing = await tx.runs.get(run.id);
      if (existing) {
        if (existing.taskId === run.taskId && same(existing as Run, run, asInterruptedRun)) adoptedRuns.add(run.id); // schon da: Dateien dürfen ergänzt werden
        else skip("run", run.id, "ID-Kollision: Die ID gibt es hier schon mit anderem Inhalt");
        continue;
      }
      if (!adopt) continue;
      const arrivedRun = asInterruptedRun(run);
      await tx.runs.insert(arrivedRun);
      counts.runs++;
      if (arrivedRun.status !== run.status) counts.interruptedRuns++;
      adoptedRuns.add(run.id);
    }
    for (const e of t.events ?? []) if (adoptedRuns.has(e.runId) && e.lines.length > 0) plan.events.push({ runId: e.runId, lines: e.lines });
    for (const p of t.patches ?? []) if (adoptedRuns.has(p.runId)) plan.patches.push({ runId: p.runId, data: p.dataBase64 });
    // Zustand: Rückmeldungen (outbox) nur bei neu übernommenen Aufgaben, sonst könnte etwas doppelt beim Ticketsystem ankommen.
    if (t.state.intake) {
      const outbox = adopt
        ? t.state.intake.outbox.map((e) => (e.kind === "status" && TASK_INTERRUPTED.has(e.value) ? { ...e, value: "failed" } : e))
        : [];
      plan.intake.tasks[t.task.id] = { ...t.state.intake, outbox } as TaskIntakeExport;
    }
    if (t.state.ci) plan.ci[t.task.id] = t.state.ci;
    if (t.state.ignoredLog && adopt) plan.ignored[t.task.id] = t.state.ignoredLog;
    if (t.state.reviews) plan.reviews[t.task.id] = t.state.reviews;
    if (t.state.reviewAgent) plan.reviewAgent[t.task.id] = t.state.reviewAgent;
    // Kosten je Lauf nur bei neu übernommenen Aufgaben (und nur für ihre übernommenen Läufe), sonst würde doppelt gezählt
    if (t.state.runUsage && adopt) {
      const own = Object.fromEntries(Object.entries(t.state.runUsage).filter(([runId]) => adoptedRuns.has(runId)));
      if (Object.keys(own).length > 0) plan.runUsage[t.task.id] = own;
    }
    if (t.state.clarifications) plan.clarifications[t.task.id] = t.state.clarifications;
  }
}
