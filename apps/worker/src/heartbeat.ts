import type { Logger } from "@quine/plugin-sdk";
import { HttpError, type ServerApi } from "./api.js";
import type { CancelReason } from "./sender.js";

export interface HeartbeatOptions {
  api: Pick<ServerApi, "heartbeat">;
  jobId: string;
  lockToken: string;
  /** Dauer der Sperre; spätestens nach der Hälfte davon folgt der nächste Herzschlag, wenn nichts anderes die Sperre verlängert hat */
  lockMs: number;
  /** Abstand überschreiben (Konfiguration `QUINE_HEARTBEAT_MS`) */
  intervalMs?: number | undefined;
  onCancel(reason: CancelReason): void;
  log: Logger;
}

/** Anteil der Sperrdauer, nach dem spätestens ein Herzschlag fällig ist: etwas früher als die Hälfte, als Sicherheitsabstand. */
export const HEARTBEAT_FRACTION = 0.4;

/**
 * Hält die Sperre eines Jobs in langen stillen Phasen am Leben (`POST /worker/jobs/:id/heartbeat`).
 * Jedes erfolgreiche `POST /runs/:id/events` verlängert die Sperre ebenfalls; `touch()` merkt das, damit nur
 * dann ein Herzschlag geschickt wird, wenn seit der letzten Verlängerung `lockMs * 0,4` vergangen sind.
 */
export class Heartbeat {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private lastExtension = Date.now();
  /** Anzahl gesendeter Herzschläge (für Tests und Diagnose) */
  sent = 0;
  readonly intervalMs: number;

  constructor(private readonly options: HeartbeatOptions) {
    this.intervalMs = Math.max(10, options.intervalMs ?? Math.floor(options.lockMs * HEARTBEAT_FRACTION));
  }

  start(): void {
    this.stopped = false;
    this.lastExtension = Date.now();
    this.schedule();
  }

  /** Die Sperre wurde gerade verlängert (Ereignisse angenommen). `at` ist der Beginn des Aufrufs. */
  touch(at: number = Date.now()): void {
    this.lastExtension = Math.max(this.lastExtension, at);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule(): void {
    if (this.stopped) return;
    const wait = Math.max(5, this.lastExtension + this.intervalMs - Date.now());
    this.timer = setTimeout(() => void this.tick(), wait);
    this.timer.unref();
  }

  private async tick(): Promise<void> {
    if (this.stopped) return;
    if (Date.now() < this.lastExtension + this.intervalMs - 5) return this.schedule(); // zwischendurch verlängert
    const startedAt = Date.now();
    try {
      const res = await this.options.api.heartbeat(this.options.jobId, this.options.lockToken);
      this.sent += 1;
      this.touch(startedAt);
      if (res.cancel) {
        this.stop();
        this.options.onCancel("server-cancel");
        return;
      }
    } catch (error) {
      if (error instanceof HttpError && (error.status === 409 || error.status === 404)) {
        this.stop();
        this.options.onCancel("lock-lost");
        return;
      }
      // Netzfehler: bald erneut versuchen, solange die Sperre noch halten kann.
      this.options.log.warn("Herzschlag fehlgeschlagen, neuer Versuch folgt", {
        jobId: this.options.jobId,
        message: error instanceof Error ? error.message : String(error),
      });
      this.lastExtension = Math.min(this.lastExtension, Date.now() - this.intervalMs + Math.min(1000, Math.floor(this.intervalMs / 4)));
    }
    this.schedule();
  }
}

/** Dauer der Sperre eines frisch vergebenen Jobs: `lockedUntil` minus Zeit des Servers (sonst die lokale Zeit). */
export function estimateLockMs(lockedUntil: string | undefined, serverTime: number | undefined, receivedAt: number, fallbackMs = 5 * 60_000): number {
  const until = lockedUntil === undefined ? Number.NaN : Date.parse(lockedUntil);
  if (Number.isNaN(until)) return fallbackMs;
  // Normalfall: Die Uhren gehen gleich, dann ist die lokale Zeit genauer als der sekundengenaue Date-Header.
  // Weichen sie um mehr als 2,5 s ab, gilt die Zeit des Servers (der Header geht bis zu 1 s nach; 500 ms Mitte).
  const base = serverTime !== undefined && Math.abs(serverTime - receivedAt) > 2500 ? serverTime + 500 : receivedAt;
  const ms = until - base;
  return ms >= 100 && ms <= 24 * 3600_000 ? ms : fallbackMs;
}
