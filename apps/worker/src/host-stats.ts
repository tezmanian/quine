import * as os from "node:os";
import type { SandboxProvider } from "@quine/plugin-sdk";

/** Last des Rechners, auf dem der Worker läuft (Bericht an den Server, Feld `host`; alles optional) */
export interface HostReport {
  /** Auslastung aller Kerne seit der letzten Messung, 0 bis 100 (im Container: der Host, nicht das cgroup-Limit) */
  cpuPercent?: number;
  memTotalBytes?: number;
  memFreeBytes?: number;
  /** Laufende Sandbox-Container (ohne Docker-Zugriff: die Zahl der laufenden Jobs) */
  containers?: number;
}

type CpuTimes = { user: number; nice: number; sys: number; idle: number; irq: number };
export interface HostOs {
  cpus: () => { times: CpuTimes }[];
  totalmem: () => number;
  freemem: () => number;
}
type CountProvider = SandboxProvider & { containerCount?: () => Promise<number | undefined> };

const totals = (cpus: { times: CpuTimes }[]): { busy: number; total: number } => {
  let busy = 0;
  let total = 0;
  for (const { times } of cpus) {
    const all = times.user + times.nice + times.sys + times.idle + times.irq;
    total += all;
    busy += all - times.idle;
  }
  return { busy, total };
};

/**
 * Misst CPU (Differenz zweier Messungen von `os.cpus()`), RAM und Container. Die erste Messung hat keine Differenz und meldet
 * keine CPU. Jeder Fehler lässt nur das jeweilige Feld weg; `sample` wirft nie.
 */
export class HostStats {
  private previous: { busy: number; total: number } | undefined;

  constructor(
    private readonly opts: { sandbox?: SandboxProvider; runningJobs?: () => number; os?: HostOs } = {},
  ) {}

  async sample(): Promise<HostReport> {
    const host = this.opts.os ?? os;
    const out: HostReport = {};
    try {
      const now = totals(host.cpus());
      const prev = this.previous;
      this.previous = now;
      if (prev && now.total > prev.total) {
        const percent = ((now.busy - prev.busy) / (now.total - prev.total)) * 100;
        if (Number.isFinite(percent)) out.cpuPercent = Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10;
      }
    } catch {
      // CPU nicht lesbar: Feld fehlt
    }
    try {
      const total = host.totalmem();
      const free = host.freemem();
      if (Number.isFinite(total) && total > 0 && Number.isFinite(free) && free >= 0) {
        out.memTotalBytes = Math.round(total);
        out.memFreeBytes = Math.round(Math.min(free, total));
      }
    } catch {
      // RAM nicht lesbar: Felder fehlen
    }
    try {
      const sandbox = this.opts.sandbox as CountProvider | undefined;
      let count: number | undefined;
      if (sandbox && typeof sandbox.containerCount === "function") count = await sandbox.containerCount().catch(() => undefined);
      count ??= this.opts.runningJobs?.();
      if (count !== undefined && Number.isInteger(count) && count >= 0) out.containers = count;
    } catch {
      // Container-Zahl unbekannt: Feld fehlt
    }
    return out;
  }
}
