import type { AgentEvent, Logger } from "@quine/plugin-sdk";
import { HttpError, isTransient, type ServerApi } from "./api.js";

/** Warum der Lauf nicht mehr dem Worker gehört. */
export type CancelReason = "server-cancel" | "lock-lost";

export interface SenderOptions {
  api: Pick<ServerApi, "events">;
  runId: string;
  jobId: string;
  lockToken: string;
  /** Wiederholungen bei Netzfehlern und 5xx */
  retries: number;
  retryDelayMs: number;
  /** Der Server hat den Lauf abgebrochen (`cancel: true`) oder die Sperre ist verloren (409, 404) */
  onCancel(reason: CancelReason): void;
  /** Ein Aufruf wurde angenommen; die Sperre ist damit verlängert (Zeit: Beginn des Aufrufs) */
  onAccepted(startedAt: number): void;
  /** Maskiert Ereignisse vor dem Senden (Geheimnisse des Laufs, Entscheidung 0037) */
  mask?: (event: AgentEvent) => AgentEvent;
  log: Logger;
  sleep?: (ms: number) => Promise<void>;
}

const BATCH = 200;

/**
 * Schickt `AgentEvent`s in der Reihenfolge, in der sie entstehen, an den Server. Ein Aufruf geht sofort los,
 * wenn keiner läuft; während einer läuft, sammeln sich die nächsten Ereignisse und gehen gemeinsam hinterher
 * (keine künstliche Verzögerung, kein Umordnen). `flush()` wartet, bis alles gesendet ist.
 *
 * Antwortet der Server mit `cancel: true`, 409 (Sperre verloren) oder 404, ruft der Sender `onCancel` und
 * verwirft alles Weitere. Bei Netzfehlern wird `retries`-mal wiederholt, danach geht der Block verloren
 * (der Lauf selbst geht weiter, das Ergebnis meldet der Worker am Ende getrennt).
 */
export class EventSender {
  private queue: AgentEvent[] = [];
  private pumping: Promise<void> | undefined;
  private closed = false;
  /** Anzahl der Blöcke, die trotz Wiederholungen nicht ankamen */
  dropped = 0;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly options: SenderOptions) {
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  push(event: AgentEvent): void {
    if (this.closed) return;
    this.queue.push(this.options.mask ? this.options.mask(event) : event);
    this.kick();
  }

  /** Wartet, bis alle bisher übergebenen Ereignisse gesendet (oder verworfen) sind. */
  async flush(): Promise<void> {
    while (this.pumping !== undefined || (this.queue.length > 0 && !this.closed)) {
      if (this.pumping === undefined) this.kick();
      await this.pumping;
    }
  }

  /** Nimmt nichts mehr an und verwirft, was noch wartet. */
  close(): void {
    this.closed = true;
    this.queue = [];
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private kick(): void {
    if (this.pumping !== undefined) return;
    this.pumping = this.pump().finally(() => {
      this.pumping = undefined;
      if (this.queue.length > 0 && !this.closed) this.kick();
    });
  }

  private async pump(): Promise<void> {
    while (this.queue.length > 0 && !this.closed) {
      const batch = this.queue.splice(0, BATCH);
      await this.send(batch);
    }
  }

  private async send(batch: AgentEvent[]): Promise<void> {
    const { api, runId, jobId, lockToken, retries, retryDelayMs, log } = this.options;
    for (let attempt = 0; ; attempt++) {
      const startedAt = Date.now();
      try {
        const res = await api.events(runId, jobId, lockToken, batch);
        this.options.onAccepted(startedAt);
        if (res.cancel) {
          this.close();
          this.options.onCancel("server-cancel");
        }
        return;
      } catch (error) {
        if (error instanceof HttpError && (error.status === 409 || error.status === 404)) {
          // 409: Sperre verloren (abgelaufen und neu vergeben, Job geschlossen). 404: Lauf oder Job gibt es nicht mehr.
          this.close();
          this.options.onCancel("lock-lost");
          return;
        }
        if (isTransient(error) && attempt < retries) {
          await this.sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        this.dropped += 1;
        log.warn("Ereignisse konnten nicht gesendet werden und gehen verloren", {
          runId,
          count: batch.length,
          message: this.options.mask ? maskText(this.options.mask, error instanceof Error ? error.message : String(error)) : error instanceof Error ? error.message : String(error),
        });
        return;
      }
    }
  }
}

/** Text durch die Maske des Senders schicken (als `message`-Ereignis) */
function maskText(mask: (event: AgentEvent) => AgentEvent, text: string): string {
  const out = mask({ type: "message", text });
  return out.type === "message" ? out.text : text;
}
