import { randomBytes } from "node:crypto";
import type { Id, IsoDate } from "@factory/plugin-sdk";

/** UUID v7 (RFC 9562): 48 Bit Unix-Millisekunden, danach Zufall. Zeitlich sortierbar. */
export function uuidv7(now: number = Date.now()): Id {
  const b = randomBytes(16);
  b[0] = (now / 2 ** 40) & 0xff;
  b[1] = (now / 2 ** 32) & 0xff;
  b[2] = (now >>> 24) & 0xff;
  b[3] = (now >>> 16) & 0xff;
  b[4] = (now >>> 8) & 0xff;
  b[5] = now & 0xff;
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70; // Version 7
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80; // Variante 10
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Bringt einen Zeitstempel in die feste Form `YYYY-MM-DDTHH:mm:ss.sssZ`, damit
 * Textvergleiche in SQL der zeitlichen Reihenfolge entsprechen.
 */
export function toIso(value: string | Date, field: string): IsoDate {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) throw new RangeError(`${field}: kein gültiger Zeitstempel: ${String(value)}`);
  return date.toISOString();
}

/** Einfacher Mutex: Aufgaben laufen nacheinander in der Reihenfolge des Aufrufs. */
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<R>(fn: () => Promise<R> | R): Promise<R> {
    const result = this.tail.then(fn, fn);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
