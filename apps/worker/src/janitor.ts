import type { Logger, SandboxProvider } from "@quine/plugin-sdk";

/** Abstand des Aufräumens verwaister Sandboxes (`QUINE_ORPHAN_SWEEP_MS`, 0 = aus) */
export const DEFAULT_ORPHAN_SWEEP_MS = 60 * 60_000;
/** Wartezeit bis zum zweiten Versuch, wenn `destroy` scheitert */
export const DESTROY_RETRY_MS = 5 * 60_000;
/** Sandboxes, die jünger sind, fasst der Sweep nie an (die ID entsteht beim Anlegen, der Ordner schon vorher) */
export const MIN_ORPHAN_AGE_MS = 10 * 60_000;

/** Optionale Fähigkeiten des Docker-Providers, die nicht im SDK-Interface stehen */
export type JanitorSandbox = SandboxProvider & {
  list?: () => Promise<string[]>;
  pruneOldImages?: () => Promise<string[]>;
};

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Zeitpunkt der Anlage aus einer UUID v7 (48 Bit Millisekunden vorn). Andere IDs (keine v7) haben keinen: `undefined`,
 * sie gelten als alt.
 */
export function idCreatedAt(id: string): number | undefined {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-7[0-9a-f]{3}-/.exec(id);
  if (!m) return undefined;
  return Number.parseInt(`${m[1]}${m[2]}`, 16);
}

/**
 * Merkt sich die Sandboxes laufender Jobs dieses Workers und ob gerade eine angelegt wird. Der Janitor räumt nur auf, was
 * hier nicht steht. Hält außerdem die Timer der Wiederholung von `destroy`, damit `Worker.stop` sie löschen kann.
 */
export class SandboxRegistry {
  readonly ids = new Set<string>();
  readonly timers = new Set<NodeJS.Timeout>();
  private pending = 0;

  /** Mindestens ein `create` läuft: Ordner und Container können existieren, ohne dass die ID schon bekannt ist */
  get creating(): boolean {
    return this.pending > 0;
  }

  async track<T extends { id: string }>(create: () => Promise<T>): Promise<T> {
    this.pending += 1;
    try {
      const ws = await create();
      this.ids.add(ws.id);
      return ws;
    } finally {
      this.pending -= 1;
    }
  }

  release(id: string): void {
    this.ids.delete(id);
  }

  /** Löscht alle geplanten Wiederholungen */
  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}

/**
 * Entfernt eine Sandbox. Scheitert das, wird einmal nach `delayMs` (Standard 5 min) wiederholt; ein zweiter Fehler wird als
 * Fehler geloggt, einen dritten Versuch gibt es nicht (der Sweep des Janitors fängt den Rest). Der Timer ist `unref` und steht
 * in `timers`. Wirft nie; Rückgabe: erster Versuch erfolgreich.
 */
export async function destroyWithRetry(sandbox: SandboxProvider, id: string, log: Logger, delayMs: number = DESTROY_RETRY_MS, timers?: Set<NodeJS.Timeout>): Promise<boolean> {
  try {
    await sandbox.destroy(id);
    return true;
  } catch (error) {
    log.warn("Sandbox konnte nicht entfernt werden, neuer Versuch folgt", { sandbox: id, message: describe(error), neuerVersuchInMs: delayMs });
  }
  const timer: NodeJS.Timeout = setTimeout(() => {
    timers?.delete(timer);
    sandbox.destroy(id).catch((error: unknown) => log.error("Sandbox konnte auch im zweiten Versuch nicht entfernt werden", { sandbox: id, message: describe(error) }));
  }, delayMs);
  timer.unref?.();
  timers?.add(timer);
  return false;
}

export interface SweepStats {
  removedTotal: number;
  failedTotal: number;
  /** ISO-Zeit des letzten Laufs */
  lastSweepAt?: string;
}

export interface JanitorOptions {
  sandbox: JanitorSandbox;
  registry: SandboxRegistry;
  log: Logger;
  /** Abstand in ms; 0 = kein Timer (`sweep()` bleibt aufrufbar) */
  intervalMs: number;
  minAgeMs?: number;
  now?: () => number;
}

/** Räumt regelmäßig verwaiste Sandboxes auf (ohne laufenden Job dieses Workers) und alte Image-Versionen. */
export class SandboxJanitor {
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<string[]> | undefined;
  private removed = 0;
  private failed = 0;
  private lastSweepAt: string | undefined;

  constructor(private readonly opts: JanitorOptions) {}

  get stats(): SweepStats {
    return { removedTotal: this.removed, failedTotal: this.failed, ...(this.lastSweepAt ? { lastSweepAt: this.lastSweepAt } : {}) };
  }

  start(): void {
    if (this.timer || this.opts.intervalMs <= 0) return;
    this.timer = setInterval(() => void this.sweep(), this.opts.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Ein Lauf; ein laufender wird nicht noch einmal gestartet (der Aufrufer bekommt dessen Ergebnis). Wirft nie. Rückgabe: entfernte IDs. */
  sweep(): Promise<string[]> {
    this.running ??= this.doSweep().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async doSweep(): Promise<string[]> {
    const { sandbox, registry, log } = this.opts;
    const now = (this.opts.now ?? Date.now)();
    const minAge = this.opts.minAgeMs ?? MIN_ORPHAN_AGE_MS;
    const removed: string[] = [];
    try {
      if (registry.creating) {
        log.debug("Aufräumen verwaister Sandboxes übersprungen: eine Sandbox wird gerade angelegt");
        return removed;
      }
      this.lastSweepAt = new Date(now).toISOString();
      if (typeof sandbox.list === "function") {
        const orphans = (await sandbox.list()).filter((id) => {
          if (registry.ids.has(id)) return false;
          const created = idCreatedAt(id);
          return created === undefined || now - created >= minAge;
        });
        // Zwischen list() und destroy() kann ein Job anlaufen: Vor jedem Entfernen erneut prüfen.
        for (const id of orphans) {
          if (registry.ids.has(id) || registry.creating) continue;
          try {
            await sandbox.destroy(id);
            removed.push(id);
            this.removed += 1;
          } catch (error) {
            this.failed += 1;
            log.warn("Verwaiste Sandbox konnte nicht entfernt werden", { sandbox: id, message: describe(error) });
          }
        }
        if (removed.length > 0) log.warn("Verwaiste Sandboxes entfernt", { anzahl: removed.length });
      }
      if (typeof sandbox.pruneOldImages === "function") await sandbox.pruneOldImages();
    } catch (error) {
      log.warn("Aufräumen verwaister Sandboxes fehlgeschlagen", { message: describe(error) });
    }
    return removed;
  }
}
