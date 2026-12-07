import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import { ApiError } from "./errors.js";

/**
 * Einstellungen in der Web-UI (Entscheidung 0019, Baustein B).
 *
 * `<dataDir>/settings.json` enthält **nur** die in der UI gesetzten Werte; nur der Server schreibt (atomar). Umgebung und
 * `worker-plugins.json` des Workers kennt der Server nicht: Den wirksamen Wert bildet der Worker selbst
 * (UI-Wert > eigene Umgebung/Datei > Standard) und meldet ihn mit `POST /worker/settings`; der Server hält die letzte Meldung
 * je Worker nur im Arbeitsspeicher.
 */

export const GLOBAL_KEYS = ["worker.concurrency", "agent.timeoutMs", "snapshot.intervalMs"] as const;
export type GlobalKey = (typeof GLOBAL_KEYS)[number];
export const PROJECT_KEYS = ["snapshot.intervalMs"] as const;
export type ProjectKey = (typeof PROJECT_KEYS)[number];

export const MAX_CONCURRENCY = 8;
export const MIN_TIMEOUT_MS = 60_000;

/** Standardwerte, wie der Worker sie anwendet (für die Anzeige in der UI). */
export const DEFAULTS: Readonly<Record<GlobalKey, number>> = {
  "worker.concurrency": 1,
  "agent.timeoutMs": 2 * 60 * 60_000,
  "snapshot.intervalMs": 10 * 60_000,
};

const concurrency = z
  .number({ invalid_type_error: "worker.concurrency muss eine Zahl sein" })
  .int("worker.concurrency muss eine ganze Zahl sein")
  .min(1, "worker.concurrency muss mindestens 1 sein")
  .max(MAX_CONCURRENCY, `worker.concurrency darf höchstens ${MAX_CONCURRENCY} sein`);
const timeout = z
  .number({ invalid_type_error: "agent.timeoutMs muss eine Zahl sein" })
  .int("agent.timeoutMs muss eine ganze Zahl (Millisekunden) sein")
  .min(MIN_TIMEOUT_MS, "agent.timeoutMs muss mindestens 1 Minute (60000 ms) sein");
const interval = z
  .number({ invalid_type_error: "snapshot.intervalMs muss eine Zahl sein" })
  .int("snapshot.intervalMs muss eine ganze Zahl (Millisekunden) sein")
  .min(0, "snapshot.intervalMs darf nicht negativ sein (0 = aus)");

/** Deutsche Meldungen auch für unbekannte Schlüssel. */
const errorMap: z.ZodErrorMap = (issue, ctx) => {
  if (issue.code === "unrecognized_keys") return { message: `Unbekannte Einstellung: ${issue.keys.join(", ")}` };
  return { message: ctx.defaultError };
};

const storedSchema = z
  .object({
    global: z.object({ "worker.concurrency": concurrency, "agent.timeoutMs": timeout, "snapshot.intervalMs": interval }).partial().strict().default({}),
    projects: z.record(z.object({ "snapshot.intervalMs": interval }).partial().strict()).default({}),
  })
  .strict();

const patchSchema = z
  .object({
    "worker.concurrency": concurrency.nullable().optional(),
    "agent.timeoutMs": timeout.nullable().optional(),
    "snapshot.intervalMs": interval.nullable().optional(),
    projects: z.record(z.object({ "snapshot.intervalMs": interval.nullable().optional() }).strict()).optional(),
  })
  .strict();

type Stored = z.infer<typeof storedSchema>;
export type SettingsPatch = z.infer<typeof patchSchema>;

/** Was der Worker meldet: der wirksame Wert und woher er kommt (Sicht des Workers). */
const sourceSchema = z.enum(["env", "file", "default"]);
const effectiveValue = z.object({ value: z.number().finite(), source: sourceSchema }).strict();
export const workerReportSchema = z
  .object({
    workerId: z.string().trim().min(1).max(100).default("worker"),
    effective: z
      .object({
        "worker.concurrency": effectiveValue,
        "agent.timeoutMs": effectiveValue,
        "agent.maxTimeoutMs": z.number().finite().nullable().optional(),
      })
      .strict(),
  })
  .strict();
export type WorkerReport = z.infer<typeof workerReportSchema>;

export interface WorkerSettingsView {
  workerId: string;
  /** Zeitpunkt der letzten Meldung (ISO) */
  reportedAt: string;
  effective: WorkerReport["effective"];
}

/** Antwort von `GET /api/settings` */
export interface SettingsView {
  /** In der UI gesetzte globale Werte (`null` = nicht gesetzt) und der Standard */
  global: Record<GlobalKey, { ui: number | null; default: number }>;
  /** Werte je Projekt; nur Projekte mit gesetztem Wert */
  projects: Record<Id, Partial<Record<ProjectKey, number>>>;
  /** Letzte Meldungen der Worker (nur Arbeitsspeicher; ältere als `WORKER_REPORT_TTL_MS` fallen weg) */
  workers: WorkerSettingsView[];
}

/** Antwort von `POST /worker/settings`: nur die UI-Werte (`null` = nicht gesetzt) */
export interface WorkerSettingsReply {
  values: Record<GlobalKey, number | null>;
  projects: Record<Id, Partial<Record<ProjectKey, number>>>;
}

export const WORKER_REPORT_TTL_MS = 10 * 60_000;

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export class SettingsService {
  private readonly path: string;
  private state: Stored = { global: {}, projects: {} };
  private loaded: Promise<void> | undefined;
  /** Schreibvorgänge nacheinander, damit sich gleichzeitige PATCH-Anfragen nicht überschreiben */
  private queue: Promise<unknown> = Promise.resolve();
  private readonly reports = new Map<string, WorkerSettingsView>();

  constructor(
    dataDir: string,
    private readonly log: Logger,
    private readonly projectExists: (id: Id) => Promise<boolean>,
    private readonly now: () => Date = () => new Date(),
  ) {
    this.path = join(dataDir, "settings.json");
  }

  /** Liest die Datei (einmal). Fehlt sie oder ist sie kaputt: leer; eine kaputte Datei bleibt bis zum nächsten PATCH unverändert. */
  load(): Promise<void> {
    this.loaded ??= this.read();
    return this.loaded;
  }

  private async read(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("settings.json konnte nicht gelesen werden; es gelten die Standardwerte", { message: (error as Error).message });
      return;
    }
    try {
      const parsed = storedSchema.safeParse(JSON.parse(text), { errorMap });
      if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
      this.state = parsed.data;
    } catch (error) {
      this.log.warn("settings.json ist ungültig und wird ignoriert; es gelten die Standardwerte", { message: error instanceof Error ? error.message : String(error) });
    }
  }

  async view(): Promise<SettingsView> {
    await this.load();
    const global = {} as SettingsView["global"];
    for (const key of GLOBAL_KEYS) global[key] = { ui: this.state.global[key] ?? null, default: DEFAULTS[key] };
    return { global, projects: this.projectValues(), workers: this.workers() };
  }

  /** Nur die UI-Werte, für den Worker. */
  async forWorker(): Promise<WorkerSettingsReply> {
    await this.load();
    const values = {} as WorkerSettingsReply["values"];
    for (const key of GLOBAL_KEYS) values[key] = this.state.global[key] ?? null;
    return { values, projects: this.projectValues() };
  }

  /** Merkt sich die Meldung eines Workers (nur im Arbeitsspeicher) und antwortet mit den UI-Werten. */
  async report(input: WorkerReport): Promise<WorkerSettingsReply> {
    this.reports.set(input.workerId, { workerId: input.workerId, reportedAt: this.now().toISOString(), effective: input.effective });
    return this.forWorker();
  }

  /**
   * Ändert eine Teilmenge; `null` setzt zurück. Prüft vollständig, bevor etwas geschrieben wird (alles oder nichts).
   * Unbekannte Schlüssel: 400, unbekannte Projekt-ID: 404.
   */
  async update(raw: unknown): Promise<SettingsView> {
    const parsed = patchSchema.safeParse(raw, { errorMap });
    if (!parsed.success) {
      const details = parsed.error.issues.map((i) => `${i.path.join(".") || "(Wurzel)"}: ${i.message}`);
      throw new ApiError(400, "invalid_settings", details[0] ?? "Ungültige Einstellungen", details);
    }
    const patch = parsed.data;
    for (const id of Object.keys(patch.projects ?? {})) {
      if (!SAFE_PROJECT_ID.test(id) || !(await this.projectExists(id))) throw new ApiError(404, "not_found", `Projekt ${id} nicht gefunden`);
    }
    // Schreiben nacheinander: jeder Auftrag baut auf dem Stand des vorigen auf.
    const job = this.queue.then(async () => {
      await this.load();
      const next: Stored = structuredClone(this.state);
      for (const key of GLOBAL_KEYS) {
        const value = patch[key];
        if (value === undefined) continue;
        if (value === null) delete next.global[key];
        else next.global[key] = value;
      }
      for (const [id, values] of Object.entries(patch.projects ?? {})) {
        const entry = { ...(next.projects[id] ?? {}) };
        for (const key of PROJECT_KEYS) {
          const value = values[key];
          if (value === undefined) continue;
          if (value === null) delete entry[key];
          else entry[key] = value;
        }
        if (Object.keys(entry).length === 0) delete next.projects[id];
        else next.projects[id] = entry;
      }
      await this.write(next);
      this.state = next;
    });
    this.queue = job.catch(() => undefined);
    await job;
    return this.view();
  }

  /** Temporäre Datei im selben Ordner, dann `rename`: ein Leser sieht nie eine halbe Datei. */
  private async write(state: Stored): Promise<void> {
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
      await rename(tmp, this.path);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  private projectValues(): SettingsView["projects"] {
    return structuredClone(this.state.projects);
  }

  private workers(): WorkerSettingsView[] {
    const cutoff = this.now().getTime() - WORKER_REPORT_TTL_MS;
    for (const [id, report] of this.reports) if (Date.parse(report.reportedAt) < cutoff) this.reports.delete(id);
    return [...this.reports.values()].sort((a, b) => b.reportedAt.localeCompare(a.reportedAt));
  }
}
