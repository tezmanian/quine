import { statfs } from "node:fs/promises";
import type { Logger, SandboxProvider } from "@quine/plugin-sdk";

/** Unter diesem Anteil freien Platzes nimmt der Worker keine neuen Jobs an (`QUINE_MIN_FREE_PERCENT`, 0 = aus) */
export const DEFAULT_MIN_FREE_PERCENT = 10;
/** So lange gilt eine Messung */
export const DISK_CACHE_MS = 60_000;

/** Ein gemessener Ort; `label` ist `docker` oder `data` (nie ein Pfad) */
export interface DiskEntry {
  label: string;
  freeBytes: number;
  totalBytes: number;
  freePercent: number;
}

/** Bericht an den Server (`POST /worker/settings`, Feld `disk`) */
export interface DiskReport {
  entries: DiskEntry[];
  /** `false` = Platz unter der Grenze, der Worker holt keine Jobs */
  accepting: boolean;
  minFreePercent: number;
}

export interface DiskState extends DiskReport {
  lowSpace: boolean;
  /** Messung gelungen (sonst: fail open) */
  measured: boolean;
}

type UsageProvider = SandboxProvider & { diskUsage?: () => Promise<{ label: string; freeBytes: number; totalBytes: number }[]> };
type StatFs = (path: string) => Promise<{ bsize: number; blocks: number; bavail: number }>;

export interface DiskMonitorOptions {
  sandbox: SandboxProvider;
  dataDir: string;
  /** Grenze in Prozent frei; 0 = keine Sperre */
  minFreePercent: number;
  log: Logger;
  now?: () => number;
  cacheMs?: number;
  statfs?: StatFs;
}

const toEntry = (label: string, freeBytes: number, totalBytes: number): DiskEntry => ({
  label,
  freeBytes,
  totalBytes,
  freePercent: totalBytes > 0 ? Math.round((freeBytes / totalBytes) * 1000) / 10 : 0,
});

/**
 * Misst den freien Platz (Docker-Datenordner und `data/` über `diskUsage()` des Providers; ohne diese Methode nur `dataDir`)
 * und merkt es sich `cacheMs`. Nicht messbar: `lowSpace` bleibt `false` (fail open), mit Warnung beim Wechsel.
 */
export class DiskMonitor {
  private cached: { at: number; state: DiskState } | undefined;
  private inflight: Promise<DiskState> | undefined;
  private unmeasuredLogged = false;

  constructor(private readonly opts: DiskMonitorOptions) {}

  /** Letzte Messung (ohne neu zu messen) */
  get last(): DiskState | undefined {
    return this.cached?.state;
  }

  async check(): Promise<DiskState> {
    const now = (this.opts.now ?? Date.now)();
    if (this.cached && now - this.cached.at < (this.opts.cacheMs ?? DISK_CACHE_MS)) return this.cached.state;
    this.inflight ??= this.measure().finally(() => {
      this.inflight = undefined;
    });
    const state = await this.inflight;
    this.cached = { at: (this.opts.now ?? Date.now)(), state };
    return state;
  }

  private async measure(): Promise<DiskState> {
    const { sandbox, log, minFreePercent } = this.opts;
    let entries: DiskEntry[] = [];
    try {
      const usage = typeof (sandbox as UsageProvider).diskUsage === "function" ? await (sandbox as UsageProvider).diskUsage?.() : undefined;
      entries = (usage ?? []).map((u) => toEntry(u.label, u.freeBytes, u.totalBytes));
    } catch (error) {
      log.warn("Plattenplatz laut Sandbox-Plugin nicht messbar", { message: error instanceof Error ? error.message : String(error) });
    }
    if (entries.length === 0) {
      try {
        const s = await (this.opts.statfs ?? ((p) => statfs(p)))(this.opts.dataDir);
        const total = s.blocks * s.bsize;
        if (Number.isFinite(total) && total > 0) entries = [toEntry("data", s.bavail * s.bsize, total)];
      } catch (error) {
        log.warn("Plattenplatz nicht messbar", { message: error instanceof Error ? error.message : String(error) });
      }
    }
    const measured = entries.length > 0;
    if (!measured && !this.unmeasuredLogged) log.warn("Plattenplatz nicht messbar: Jobs werden trotzdem angenommen");
    this.unmeasuredLogged = !measured;
    const lowSpace = minFreePercent > 0 && entries.some((e) => e.freePercent < minFreePercent);
    return { entries, accepting: !lowSpace, minFreePercent, lowSpace, measured };
  }
}

/** Bericht für den Server: nur Labels, keine Pfade */
export function toDiskReport(state: DiskState): DiskReport {
  return { entries: state.entries, accepting: state.accepting, minFreePercent: state.minFreePercent };
}
