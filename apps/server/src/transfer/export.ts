import { once } from "node:events";
import { createReadStream, createWriteStream, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";
import type { Id, Logger, Plan, Project, Run, StorageProvider, Task } from "@quine/plugin-sdk";
import type { Actor, AuthService } from "../auth.js";
import type { CiRepair } from "../ci-repair.js";
import type { DependencyIgnoreLog } from "../dependency-ignore-log.js";
import { isSystemTask } from "../learning-system.js";
import { ApiError, notFound } from "../errors.js";
import type { Clarifications } from "../clarifications.js";
import type { Intake } from "../intake.js";
import type { PatchStore } from "../patch-store.js";
import type { PluginAdmin } from "../plugin-admin.js";
import type { RunUsage } from "../run-usage.js";
import type { ReviewAgent } from "../review-agent.js";
import type { ReviewFeedbackIntake } from "../review-feedback.js";
import type { RunHistory } from "../run-history.js";
import type { AgentStore } from "../agents.js";
import { exportableServer, type McpStore } from "../mcp-servers.js";
import type { ReposStore } from "../project-repos.js";
import { exportableTarget, type NotificationStore } from "../notification-store.js";
import type { SettingsService } from "../settings.js";
import { EXPORT_FORMAT, EXPORT_VERSION, MAX_EXPORT_BYTES, type ExportRequest, type Included } from "./format.js";
import type { SkillStore } from "../skill-collection.js";
import { fileHash, treeHash, validateSkillTree } from "../skill-validate.js";
import { SecretScan, buildNamedSecrets, type KnownSecret, type NamedSecret } from "./secrets.js";

/** Zahl der Einträge je Bereich, fürs Log und für den Aufrufer. */
export interface ExportCounts {
  projects: number;
  tasks: number;
  plans: number;
  runs: number;
  patches: number;
  eventLines: number;
  users: number;
}

/** Fertige, geprüfte Datei im Datenordner. `remove()` löscht sie (idempotent). */
export interface ExportResult {
  file: string;
  /** Dateiname für den Download */
  name: string;
  /** Größe der gepackten Datei */
  bytes: number;
  included: Included[];
  counts: ExportCounts;
  /** Skills der Sammlung, die der Export ausgelassen hat (Prüfung nicht bestanden), mit Grund */
  skippedSkills: { name: string; reason: string }[];
  remove(): Promise<void>;
}

export interface ExportDeps {
  storage: StorageProvider;
  settings: Pick<SettingsService, "exportValues">;
  /** Agenten (Entscheidung 0036); fehlt = keine Agenten im Export */
  agents?: Pick<AgentStore, "exportDefaults" | "projectAgents">;
  /** Externe MCP-Server je Projekt (Entscheidung 0037); ohne Geheimnisse */
  mcp?: Pick<McpStore, "list">;
  /** Weitere Repos je Projekt (Entscheidung 0039) */
  repos?: Pick<ReposStore, "list">;
  /** Benachrichtigungsziele je Projekt und Vorlagen; nur Verweise auf Geheimnisse; fehlt = keine im Export */
  notifications?: Pick<NotificationStore, "list" | "templates">;
  /** Skill-Sammlung (Entscheidung 0036 D); fehlt = keine Skills im Export */
  skills?: Pick<SkillStore, "list" | "readTree">;
  plugins: Pick<PluginAdmin, "exportConfigs">;
  history: Pick<RunHistory, "readLines">;
  patches: Pick<PatchStore, "info" | "read" | "maxBytes">;
  intake: Pick<Intake, "exportState">;
  ci: Pick<CiRepair, "exportState">;
  /** Verlauf des Ignorierens von Abhängigkeiten (Entscheidung 0028) */
  ignoreLog?: Pick<DependencyIgnoreLog, "exportState">;
  review: Pick<ReviewFeedbackIntake, "exportState">;
  reviewAgent: Pick<ReviewAgent, "exportState">;
  /** Kosten je Lauf (Entscheidung 0035) */
  runUsage?: Pick<RunUsage, "exportState">;
  /** Verlauf der Klärung (Entscheidung 0034); ohne: nichts */
  clarifications?: Pick<Clarifications, "exportState">;
  /** Nur mit auth-Plugin */
  auth?: Pick<AuthService, "exportUsers"> | undefined;
  dataDir: string;
  log: Logger;
  now: () => Date;
  /** Bekannte Secrets (Name und Wert); die Werte verlassen diese Klasse nie */
  secrets: () => readonly KnownSecret[] | Promise<readonly KnownSecret[]>;
  quineVersion: string;
  /** Nur für Tests: kleinere Obergrenze (gepackt) */
  maxBytes?: number;
}

class TooLarge extends Error {}

/** Quine-Version aus `apps/server/package.json` (von `src/transfer` und `dist/transfer` aus gleich weit weg). */
export function readQuineVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unbekannt";
  } catch {
    return "unbekannt";
  }
}

/** Schreibt in einen gzip-Strom, der in eine Datei (0600) läuft; zählt die gepackten Bytes mit und bricht über der Grenze ab. */
class GzipFile {
  private readonly gzip = createGzip();
  private readonly done: Promise<void>;
  private failure: unknown;
  private packed = 0;

  constructor(readonly path: string, max: number) {
    const counter = new Transform({
      transform: (chunk: Buffer, _enc, cb) => {
        this.packed += chunk.length;
        if (this.packed > max) cb(new TooLarge());
        else cb(null, chunk);
      },
    });
    this.done = pipeline(this.gzip, counter, createWriteStream(path, { mode: 0o600, flags: "wx" }));
    this.done.catch((error: unknown) => {
      this.failure = error;
    });
  }

  /** Schreibt und wartet bei Rückstau (Gegendruck), bis der Strom wieder frei ist. */
  async write(data: string | Buffer): Promise<void> {
    if (this.failure !== undefined) throw this.failure;
    try {
      if (!this.gzip.write(data)) await Promise.race([once(this.gzip, "drain"), this.done]);
    } catch (error) {
      throw this.failure ?? error;
    }
    if (this.failure !== undefined) throw this.failure;
  }

  async finish(): Promise<number> {
    this.gzip.end();
    try {
      await this.done;
    } catch (error) {
      throw this.failure ?? error;
    }
    return this.packed;
  }

  /** Bricht ab (nach einem Fehler) und wartet, bis die Datei geschlossen ist (erst dann lässt sie sich sicher löschen); wirft nie. */
  async abort(): Promise<void> {
    this.gzip.destroy();
    await this.done.catch(() => undefined);
  }
}

/**
 * Export von Projekten, Einstellungen, Aufgaben und Benutzern (Entscheidung 0024, Teil Export). Die Datei entsteht als Strom:
 * Gerüst-JSON abschnittsweise, Patches (Base64) und Lauf-Ereignisse (JSON-Zeilen) blockweise, alles durch gzip in eine
 * temporäre Datei im Datenordner (`<dataDir>/exports/`, 0600), nie als ein großes Objekt im Speicher. Erst die fertige,
 * entpackt auf Secrets geprüfte Datei wird ausgeliefert. Gelesen wird nur aus Datenbank und Datenordner, nie `.env` oder Umgebung.
 */
export class ExportService {
  private readonly dir: string;
  private running = false;
  private readonly max: number;

  constructor(private readonly deps: ExportDeps) {
    this.dir = join(deps.dataDir, "exports");
    this.max = deps.maxBytes ?? MAX_EXPORT_BYTES;
  }

  /** Räumt Reste eines Absturzes auf (beim Start). */
  async cleanup(): Promise<void> {
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  async run(request: ExportRequest, actor: Pick<Actor, "id" | "displayName">): Promise<ExportResult> {
    const { storage, log } = this.deps;
    // Auswahl prüfen, bevor etwas entsteht
    const projects: Project[] = [];
    for (const sel of request.projects) {
      const project = await storage.projects.get(sel.id);
      if (!project) throw notFound("Projekt", sel.id);
      projects.push(project);
    }
    if (this.running) throw new ApiError(409, "export_running", "Es läuft schon ein Export; bitte warten, bis er fertig ist");
    this.running = true;
    const file = join(this.dir, `export-${randomBytes(8).toString("hex")}.json.gz`);
    let out: GzipFile | undefined;
    try {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      out = new GzipFile(file, this.max);
      const known = buildNamedSecrets(await this.deps.secrets(), log);
      const scope = { users: request.users === true && this.deps.auth !== undefined };
      const written = await this.write(out, request, projects, known, scope);
      const bytes = await out.finish();
      out = undefined;
      const hits = new Set([...written.hits, ...(await this.scanFile(file, known))]);
      // Ein Treffer in plugins.json heißt dort "plugins.json: NAME"; der reine Name davon entfällt.
      const names = [...hits].filter((n) => !hits.has(`plugins.json: ${n}`)).sort();
      if (names.length > 0) {
        log.warn("Export abgebrochen: Die Datei enthält bekannte Secrets", { von: actor.id, bereiche: written.included, secrets: names });
        throw new ApiError(
          422,
          "secret_in_export",
          `Der Export enthält bekannte Secrets (${names.join(", ")}) und wird nicht ausgeliefert. Sie stehen in plugins.json, in Aufgabentexten, Plänen, Lauf-Ereignissen oder Patches; dort entfernen oder die Auswahl ändern (Werte werden nie genannt).`,
          { secrets: names },
        );
      }
      const date = this.deps.now().toISOString().slice(0, 10);
      if (written.skippedSkills.length > 0) log.warn("Export: Skills ausgelassen, die Prüfung nicht bestanden haben", { skills: written.skippedSkills.map((k) => k.name) });
      log.info("Export erstellt", { von: actor.id, name: actor.displayName, bereiche: written.included, eintraege: written.counts, gepackteBytes: bytes });
      return {
        file,
        name: `quine-export-${date}.json.gz`,
        bytes,
        included: written.included,
        counts: written.counts,
        skippedSkills: written.skippedSkills,
        remove: () => rm(file, { force: true }),
      };
    } catch (error) {
      await out?.abort();
      await rm(file, { force: true }).catch(() => undefined);
      if (error instanceof TooLarge) {
        const withEvents = request.projects.some((p) => p.events === true);
        const hint = withEvents ? "Ohne Lauf-Ereignisse erneut exportieren." : "Weniger Projekte wählen.";
        log.warn("Export abgebrochen: zu groß", { von: actor.id, bereiche: Object.keys(request).filter((k) => k !== "projects"), projekte: request.projects.length, grenzeBytes: this.max });
        throw new ApiError(413, "export_too_large", `Der Export ist größer als ${Math.round(this.max / (1024 * 1024))} MB (gepackt). ${hint}`);
      }
      throw error;
    } finally {
      this.running = false;
    }
  }

  /** Schreibt die ganze Datei. Gibt die Bereiche, die Zahlen und Treffer zurück, die schon beim Schreiben auffielen (plugins.json, Patches). */
  private async write(
    out: GzipFile,
    request: ExportRequest,
    projects: readonly Project[],
    known: readonly NamedSecret[],
    scope: { users: boolean },
  ): Promise<{ included: Included[]; counts: ExportCounts; hits: Set<string>; skippedSkills: { name: string; reason: string }[] }> {
    const { deps } = this;
    const counts: ExportCounts = { projects: 0, tasks: 0, plans: 0, runs: 0, patches: 0, eventLines: 0, users: 0 };
    const hits = new Set<string>();
    const skippedSkills: { name: string; reason: string }[] = [];
    const included: Included[] = [];
    if (projects.length > 0) included.push("projects");
    if (request.projects.some((p) => p.tasks === true)) included.push("tasks");
    if (request.projects.some((p) => p.events === true)) included.push("events");
    if (request.global === true) included.push("global");
    if (request.plugins === true) included.push("plugins");
    if (scope.users) included.push("users");
    const w = (s: string): Promise<void> => out.write(s);
    const json = (v: unknown): string => JSON.stringify(v);

    await w(`{"format":${json(EXPORT_FORMAT)},"version":${EXPORT_VERSION},"exportedAt":${json(deps.now().toISOString())},"source":${json({ quineVersion: deps.quineVersion })},"included":${json(included)}`);

    const values = await deps.settings.exportValues();
    if (request.global === true) {
      const templates = (await deps.notifications?.templates()) ?? [];
      if (templates.length > 0) {
        const scan = new SecretScan(known);
        scan.feed(json(templates));
        for (const name of scan.names()) hits.add(`notifications.json: ${name}`);
      }
      await w(`,"global":${json({ settings: values.global, workers: values.workers, ...(deps.agents ? { agents: deps.agents.exportDefaults() } : {}), ...(templates.length > 0 ? { notificationTemplates: templates } : {}) }).slice(0, -1)}`);
      if (deps.skills) {
        await w(`,"skills":[`);
        await this.writeSkills(out, deps.skills, skippedSkills);
        await w("]");
      }
      await w("}");
    }
    if (request.plugins === true) {
      const text = json(deps.plugins.exportConfigs());
      const scan = new SecretScan(known);
      scan.feed(text);
      for (const name of scan.names()) hits.add(`plugins.json: ${name}`);
      await w(`,"plugins":${text}`);
    }
    if (scope.users) {
      const users = (await deps.auth?.exportUsers()) ?? [];
      counts.users = users.length;
      await w(`,"users":${json(users)}`);
    }

    await w(`,"projects":[`);
    let firstProject = true;
    for (const project of projects) {
      const sel = request.projects.find((p) => p.id === project.id);
      const projectAgents = await deps.agents?.projectAgents(project.id);
      const mcpServers = ((await deps.mcp?.list(project.id)) ?? []).map(exportableServer);
      if (mcpServers.length > 0) {
        // Zusätzlich gegen die bekannten Secrets prüfen (Treffer brechen den Export wie bei den übrigen Dateien ab)
        const scan = new SecretScan(known);
        scan.feed(json(mcpServers));
        for (const name of scan.names()) hits.add(`mcp.json: ${name}`);
      }
      const repos = (await deps.repos?.list(project.id)) ?? [];
      if (repos.length > 0) {
        const scan = new SecretScan(known);
        scan.feed(json(repos));
        for (const name of scan.names()) hits.add(`repos.json: ${name}`);
      }
      const notificationTargets = ((await deps.notifications?.list(project.id)) ?? []).map(exportableTarget);
      if (notificationTargets.length > 0) {
        const scan = new SecretScan(known);
        scan.feed(json(notificationTargets));
        for (const name of scan.names()) hits.add(`notifications.json: ${name}`);
      }
      await w(`${firstProject ? "" : ","}{"project":${json(project)},"settings":${json(values.projects[project.id] ?? {})}${projectAgents ? `,"agents":${json(projectAgents)}` : ""}${mcpServers.length > 0 ? `,"mcpServers":${json(mcpServers)}` : ""}${repos.length > 0 ? `,"repos":${json(repos)}` : ""}${notificationTargets.length > 0 ? `,"notificationTargets":${json(notificationTargets)}` : ""}`);
      firstProject = false;
      counts.projects++;
      if (sel?.tasks === true) await this.writeTasks(out, project, sel.events === true, known, counts, hits);
      await w("}");
    }
    await w("]}\n");
    return { included, counts, hits, skippedSkills };
  }

  /** Aktuelle Stände der Sammlung; ein Skill, der die Prüfung des Uploads nicht besteht (z. B. Zugangsdaten), wird ausgelassen */
  private async writeSkills(out: GzipFile, skills: NonNullable<ExportDeps["skills"]>, skipped: { name: string; reason: string }[]): Promise<void> {
    let first = true;
    for (const summary of await skills.list()) {
      try {
        const files = await skills.readTree(summary.name, summary.stand);
        const check = validateSkillTree(files, { expectedName: summary.name });
        if (!check.ok) {
          skipped.push({ name: summary.name, reason: check.errors.join("; ").slice(0, 300) });
          continue;
        }
        const entry = {
          name: summary.name,
          stand: summary.stand,
          source: summary.source,
          ...(summary.git ? { git: summary.git } : {}),
          hash: treeHash(files),
          files: files.map((f) => ({ path: f.path, mode: ((f.mode ?? 0) & 0o111) !== 0 ? 0o755 : 0o644, sha256: fileHash(f.data), dataBase64: f.data.toString("base64") })),
        };
        await out.write(`${first ? "" : ","}${JSON.stringify(entry)}`);
        first = false;
      } catch (error) {
        skipped.push({ name: summary.name, reason: `nicht lesbar: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300) });
      }
    }
  }

  private async writeTasks(out: GzipFile, project: Project, withEvents: boolean, known: readonly NamedSecret[], counts: ExportCounts, hits: Set<string>): Promise<void> {
    const { deps } = this;
    const w = (s: string): Promise<void> => out.write(s);
    const tasks: Task[] = (await deps.storage.tasks.list({ projectId: project.id })).filter((t) => !isSystemTask(t)).sort(byId);
    const plans = new Map<Id, Plan[]>();
    const runs = new Map<Id, Run[]>();
    for (const t of tasks) {
      plans.set(t.id, (await deps.storage.plans.list({ taskId: t.id })).sort(byId));
      runs.set(t.id, (await deps.storage.runs.list({ taskId: t.id })).sort(byId));
    }
    // Zustand der Dateien: der aktuelle Stand der Objekte im Speicher, nicht nur der Dateien
    const ids = tasks.map((t) => t.id);
    const intake = await deps.intake.exportState({ tasks: tasks.map((t) => ({ id: t.id, planIds: (plans.get(t.id) ?? []).map((p) => p.id) })), projectIds: [project.id] });
    const ci = await deps.ci.exportState(ids);
    const ignored = (await deps.ignoreLog?.exportState(ids)) ?? {};
    const reviews = await deps.review.exportState(ids);
    const reviewAgent = await deps.reviewAgent.exportState(ids);
    const runUsage = (await deps.runUsage?.exportState(ids)) ?? {};
    const clarifications = (await deps.clarifications?.exportState(ids)) ?? {};

    if (intake.since[project.id] !== undefined) await w(`,"intakeSince":${JSON.stringify(intake.since[project.id])}`);
    await w(`,"tasks":[`);
    let first = true;
    for (const task of tasks) {
      const taskRuns = runs.get(task.id) ?? [];
      const state = {
        ...(intake.tasks[task.id] ? { intake: intake.tasks[task.id] } : {}),
        ...(ci[task.id] ? { ci: ci[task.id] } : {}),
        ...(ignored[task.id] ? { ignoredLog: ignored[task.id] } : {}),
        ...(reviews[task.id] ? { reviews: reviews[task.id] } : {}),
        ...(reviewAgent[task.id] ? { reviewAgent: reviewAgent[task.id] } : {}),
        ...(runUsage[task.id] ? { runUsage: runUsage[task.id] } : {}),
        ...(clarifications[task.id] ? { clarifications: clarifications[task.id] } : {}),
      };
      await w(`${first ? "" : ","}{"task":${JSON.stringify(task)},"plans":${JSON.stringify(plans.get(task.id) ?? [])},"runs":${JSON.stringify(taskRuns)},"state":${JSON.stringify(state)}`);
      first = false;
      counts.tasks++;
      counts.plans += plans.get(task.id)?.length ?? 0;
      counts.runs += taskRuns.length;
      await this.writePatches(out, taskRuns, known, counts, hits);
      if (withEvents) await this.writeEvents(out, taskRuns, counts);
      await w("}");
    }
    await w("]");
  }

  /** Patches gescheiterter Läufe als Base64, blockweise (Blöcke auf Vielfache von 3 Bytes, damit das Base64 nahtlos bleibt). */
  private async writePatches(out: GzipFile, runs: readonly Run[], known: readonly NamedSecret[], counts: ExportCounts, hits: Set<string>): Promise<void> {
    const { patches } = this.deps;
    let first = true;
    for (const run of runs) {
      const info = await patches.info(run.id);
      if (!info || info.bytes > patches.maxBytes) continue;
      await out.write(`${first ? ',"patches":[' : ","}{"runId":${JSON.stringify(run.id)},"dataBase64":"`);
      first = false;
      // Im Base64 ist ein Secret nicht mehr zu sehen: die Rohbytes werden hier geprüft.
      const scan = new SecretScan(known);
      let rest: Buffer = Buffer.alloc(0);
      for await (const chunk of patches.read(run.id) as AsyncIterable<Buffer>) {
        scan.feed(chunk);
        const data = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
        const usable = data.length - (data.length % 3);
        rest = Buffer.from(data.subarray(usable));
        if (usable > 0) await out.write(data.subarray(0, usable).toString("base64"));
      }
      if (rest.length > 0) await out.write(rest.toString("base64"));
      await out.write('"}');
      for (const name of scan.names()) hits.add(name);
      counts.patches++;
    }
    if (!first) await out.write("]");
  }

  /** Lauf-Ereignisse als JSON-Zeilen je Lauf, Zeile für Zeile. */
  private async writeEvents(out: GzipFile, runs: readonly Run[], counts: ExportCounts): Promise<void> {
    let firstRun = true;
    for (const run of runs) {
      let first = true;
      for await (const line of this.deps.history.readLines(run.id)) {
        if (!isJsonObject(line)) continue; // halb geschriebene Zeile nach einem Absturz
        if (first) {
          await out.write(`${firstRun ? ',"events":[' : ","}{"runId":${JSON.stringify(run.id)},"lines":[`);
          firstRun = false;
        }
        await out.write(`${first ? "" : ","}${line}`);
        first = false;
        counts.eventLines++;
      }
      if (!first) await out.write("]}");
    }
    if (!firstRun) await out.write("]");
  }

  /** Entpackt die fertige Datei als Strom und prüft sie auf alle bekannten Secret-Formen. Gibt nur Namen zurück. */
  private async scanFile(file: string, known: readonly NamedSecret[]): Promise<string[]> {
    const scan = new SecretScan(known);
    await pipeline(createReadStream(file), createGunzip(), async (source: AsyncIterable<Buffer>) => {
      for await (const chunk of source) scan.feed(chunk);
    });
    return scan.names();
  }
}

const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function isJsonObject(line: string): boolean {
  try {
    const v: unknown = JSON.parse(line);
    return typeof v === "object" && v !== null && !Array.isArray(v);
  } catch {
    return false;
  }
}

