/**
 * Erkennung von Abo-Limits im Stream von Claude Code.
 *
 * Gesichert sind nur Teile: Die CLI (2.1.330) meldet Fehler als synthetische `assistant`-Nachricht mit
 * dem Feld `error` (z. B. `authentication_failed`) und als `result` mit `is_error`; der SDK-Typ kennt
 * dort `rate_limit`. Wie genau die Meldung bei erreichtem Abo-Limit aussieht, ist **nicht aufgezeichnet**
 * (siehe VERIFIED.md). Deshalb werden mehrere bekannte Formen erkannt:
 *
 * - `assistant.error === "rate_limit"`
 * - `rate_limit_event` mit `rate_limit_info.status` = rejected/blocked/exceeded (und `resetsAt`)
 * - Text wie „Claude AI usage limit reached|1760000000“ (Unix-Zeit nach dem Strich)
 * - Text wie „5-hour limit reached“, „You've hit your limit“, „weekly limit“
 *
 * Eine Rücksetzzeit gibt es nur, wenn sie eindeutig im Stream steht (Unix-Zeit oder ISO-Datum). Eine
 * Uhrzeit wie „resets 3pm“ ist ohne Zeitzone mehrdeutig und wird nicht geraten.
 */

const LIMIT_TEXT =
  /(usage|rate|session|weekly|monthly|5[- ]hour|five[- ]hour|opus|sonnet)\s+limit|hit your (?:\w+\s+)?limit|limit (?:reached|exceeded)|out of (?:extra )?usage/i;

export interface LimitInfo {
  limitHit: boolean;
  /** ISO-Zeit, nur wenn der Stream sie eindeutig nennt */
  resetsAt?: string;
}

/** Unix-Zeit in Sekunden oder Millisekunden, ISO-Text oder Zahlentext → ISO-Zeit; `undefined`, wenn das nicht passt. */
export function toIso(value: unknown): string | undefined {
  let ms: number | undefined;
  if (typeof value === "number" && Number.isFinite(value)) ms = value > 1e12 ? value : value * 1000;
  else if (typeof value === "string" && /^\d{9,13}$/.test(value.trim())) ms = Number(value) > 1e12 ? Number(value) : Number(value) * 1000;
  else if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value.trim())) ms = Date.parse(value);
  if (ms === undefined || Number.isNaN(ms)) return undefined;
  // Plausibel: nicht vor 2020 und nicht mehr als ein Jahr in der Zukunft gegenüber der Zeit des Lesens.
  if (ms < Date.UTC(2020, 0, 1)) return undefined;
  return new Date(ms).toISOString();
}

/** Prüft einen Text aus dem Stream auf eine Limit-Meldung. */
export function detectLimitText(text: string): LimitInfo {
  if (!LIMIT_TEXT.test(text)) return { limitHit: false };
  const epoch = /\|\s*(\d{9,13})\b/.exec(text)?.[1];
  const iso = /\b(\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)/.exec(text)?.[1];
  const resetsAt = toIso(epoch) ?? toIso(iso);
  return resetsAt === undefined ? { limitHit: true } : { limitHit: true, resetsAt };
}

/** `rate_limit_event` des Streams (Form des Agent SDK): Limit erreicht, wenn der Status eine Ablehnung ist. */
export function detectLimitEvent(event: Record<string, unknown>): LimitInfo {
  const info = event["rate_limit_info"];
  if (typeof info !== "object" || info === null) return { limitHit: false };
  const i = info as Record<string, unknown>;
  const status = typeof i["status"] === "string" ? i["status"].toLowerCase() : "";
  if (!/^(rejected|blocked|exceeded|limit_reached|denied)$/.test(status)) return { limitHit: false };
  const resetsAt = toIso(i["resetsAt"] ?? i["resets_at"]);
  return resetsAt === undefined ? { limitHit: true } : { limitHit: true, resetsAt };
}
