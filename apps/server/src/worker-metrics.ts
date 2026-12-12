import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import type { WorkerReport } from "./settings.js";

/**
 * Verlauf der Last je Worker (CPU, RAM, freie Platte je Ort, Container) für die Seite Worker. Höchstens ein Punkt je Worker und
 * 5 Minuten; Punkte älter als 24 h und Worker ohne Meldung seit mehr als 24 h werden gekappt (höchstens 288 Punkte je Worker).
 * Nur der Server schreibt, in `<dataDir>/worker-metrics.json` (atomar wie `task-pause.json`); eine kaputte Datei gilt als leer.
 */

export const METRICS_INTERVAL_MS = 5 * 60_000;
export const METRICS_WINDOW_MS = 24 * 60 * 60_000;

const pointSchema = z.object({
  at: z.string(),
  cpu: z.number().min(0).max(100).optional(),
  ramFreePercent: z.number().min(0).max(100).optional(),
  /** Freie Platte in Prozent je Ort (Label `docker`/`data`) */
  disk: z.record(z.number().min(0).max(100)).optional(),
  containers: z.number().int().min(0).optional(),
});
export type MetricPoint = z.infer<typeof pointSchema>;
const stateSchema = z.object({ version: z.literal(1).default(1), workers: z.record(z.array(pointSchema)).default({}) });
type State = z.infer<typeof stateSchema>;

const round1 = (n: number): number => Math.round(n * 10) / 10;

/** Der Punkt aus einer Meldung; `undefined`, wenn sie nichts Messbares enthält (ältere Worker). */
export function pointOf(report: Pick<WorkerReport, "host" | "disk">, at: string): MetricPoint | undefined {
  const point: MetricPoint = { at };
  const host = report.host;
  if (host?.cpuPercent !== undefined) point.cpu = round1(host.cpuPercent);
  if (host?.memTotalBytes !== undefined && host.memFreeBytes !== undefined && host.memTotalBytes > 0) {
    point.ramFreePercent = round1(Math.min(100, (host.memFreeBytes / host.memTotalBytes) * 100));
  }
  if (report.disk && report.disk.entries.length > 0) point.disk = Object.fromEntries(report.disk.entries.map((e) => [e.label, e.freePercent]));
  if (host?.containers !== undefined) point.containers = host.containers;
  return Object.keys(point).length > 1 ? point : undefined;
}

export class WorkerMetricsStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now?: () => Date }) {
    this.file = join(deps.dataDir, "worker-metrics.json");
  }

  async load(): Promise<void> {
    this.state = await this.read();
  }

  /** Verlauf je Worker, älteste zuerst; nur die letzten 24 h. */
  history(): Record<string, MetricPoint[]> {
    const cutoff = this.nowMs() - METRICS_WINDOW_MS;
    const out: Record<string, MetricPoint[]> = {};
    for (const [id, points] of Object.entries(this.state?.workers ?? {})) {
      const recent = points.filter((p) => Date.parse(p.at) >= cutoff);
      if (recent.length > 0) out[id] = recent;
    }
    return out;
  }

  /** Merkt einen Punkt aus der Meldung, höchstens einen je 5 Minuten und Worker. Wirft nie (Fehler nur als Warnung). */
  async record(workerId: string, report: Pick<WorkerReport, "host" | "disk">): Promise<void> {
    try {
      await this.mutate((s) => {
        const now = this.nowMs();
        const cutoff = now - METRICS_WINDOW_MS;
        let dirty = false;
        for (const [id, points] of Object.entries(s.workers)) {
          const kept = points.filter((p) => Date.parse(p.at) >= cutoff);
          if (kept.length === 0) {
            delete s.workers[id];
            dirty = true;
          } else if (kept.length !== points.length) {
            s.workers[id] = kept;
            dirty = true;
          }
        }
        const point = pointOf(report, new Date(now).toISOString());
        const list = s.workers[workerId] ?? [];
        const last = list[list.length - 1];
        if (point && (!last || now - Date.parse(last.at) >= METRICS_INTERVAL_MS)) {
          s.workers[workerId] = [...list, point];
          dirty = true;
        }
        return dirty;
      });
    } catch (error) {
      this.deps.log.warn("worker-metrics.json konnte nicht geschrieben werden", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
    }
  }

  private nowMs(): number {
    return (this.deps.now?.() ?? new Date()).getTime();
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("worker-metrics.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, workers: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("worker-metrics.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, workers: {} };
    }
  }

  private mutate(fn: (state: State) => boolean): Promise<void> {
    const run = this.chain.then(async () => {
      this.state ??= await this.read();
      const next = structuredClone(this.state);
      if (!fn(next)) return;
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
