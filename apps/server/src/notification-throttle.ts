import type { NotificationMessage } from "./notification-format.js";
import type { Quiet } from "./notification-store.js";

/**
 * Drosselung und Ruhezeiten für Benachrichtigungen. Nur im Speicher: Nach einem Neustart können Nachrichten doppelt gehen, und in der
 * Ruhezeit gesammelte Ereignisse gehen verloren (bewusst, siehe ARCHITECTURE.md).
 */

/** Höchstens eine Nachricht je Schlüssel (Projekt, Ziel, Aufgabe, Ereignis) in diesem Zeitraum */
export const THROTTLE_MS = 10 * 60_000;
const MAX_KEYS = 5000;
/** Höchstzahl gesammelter Nachrichten je Ziel in der Ruhezeit; weitere werden nur gezählt */
export const MAX_QUIET_ITEMS = 100;

export class NotificationThrottle {
  private readonly last = new Map<string, { at: number; suppressed: number }>();

  constructor(private readonly now: () => Date) {}

  /** `send`: jetzt senden (mit der Zahl der seither unterdrückten Nachrichten als `more`); sonst gezählt und verworfen */
  attempt(key: string): { send: boolean; more: number } {
    const at = this.now().getTime();
    this.prune(at);
    const entry = this.last.get(key);
    if (entry !== undefined && at - entry.at < THROTTLE_MS) {
      entry.suppressed += 1;
      return { send: false, more: 0 };
    }
    this.last.set(key, { at, suppressed: 0 });
    return { send: true, more: entry?.suppressed ?? 0 };
  }

  private prune(at: number): void {
    if (this.last.size < 200) return;
    for (const [key, entry] of this.last) if (at - entry.at >= 2 * THROTTLE_MS) this.last.delete(key);
    while (this.last.size > MAX_KEYS) {
      const oldest = this.last.keys().next().value;
      if (oldest === undefined) break;
      this.last.delete(oldest);
    }
  }

  size(): number {
    return this.last.size;
  }
}

/** Minuten seit Mitternacht in der Zeitzone */
export function minutesOfDay(date: Date, tz: string): number {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return hour * 60 + minute;
}

const clock = (value: string): number => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));

/** Liegt der Zeitpunkt in der Ruhezeit? Das Fenster darf über Mitternacht reichen (22:00 bis 07:00); `from` = `to` heißt: keine Ruhezeit. */
export function inQuiet(quiet: Pick<Quiet, "from" | "to" | "tz"> | undefined, date: Date): boolean {
  if (quiet === undefined) return false;
  const from = clock(quiet.from);
  const to = clock(quiet.to);
  if (from === to) return false;
  let now: number;
  try {
    now = minutesOfDay(date, quiet.tz);
  } catch {
    return false;
  }
  return from < to ? now >= from && now < to : now >= from || now < to;
}

/** Sammelt Nachrichten der Ruhezeit je Schlüssel (Projekt und Ziel) bis zur Zusammenfassung */
export class QuietBuffer {
  private readonly items = new Map<string, { messages: NotificationMessage[]; overflow: number }>();

  add(key: string, message: NotificationMessage): void {
    const entry = this.items.get(key) ?? { messages: [], overflow: 0 };
    if (entry.messages.length < MAX_QUIET_ITEMS) entry.messages.push(message);
    else entry.overflow += 1;
    this.items.set(key, entry);
  }

  /** Nimmt die gesammelten Nachrichten heraus (leer, wenn nichts da war) */
  take(key: string): { messages: NotificationMessage[]; overflow: number } {
    const entry = this.items.get(key);
    this.items.delete(key);
    return entry ?? { messages: [], overflow: 0 };
  }

  keys(): string[] {
    return [...this.items.keys()];
  }
}
