/** Cookie mit der Zeitzone des Browsers (IANA-Name), vom Browser gesetzt. */
export const TIMEZONE_COOKIE = "quine-tz";
export const FALLBACK_TIMEZONE = "UTC";

/** Gültiger IANA-Name? `Intl` wirft bei unbekannten Namen einen RangeError. */
export function isValidTimeZone(name: string | null | undefined): name is string {
  if (typeof name !== "string" || name.trim() === "" || name.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

export interface ResolvedTimeZone {
  timeZone: string;
  /** Weder Cookie noch `QUINE_TIMEZONE` gültig: UTC, in der Anzeige gekennzeichnet */
  isFallbackUtc: boolean;
}

/** Rangfolge: Cookie (Browser-Zone), dann `QUINE_TIMEZONE`, dann UTC. Ungültige Werte werden übergangen. */
export function resolveTimeZone(input: { cookie?: string | null | undefined; env?: string | null | undefined }): ResolvedTimeZone {
  if (isValidTimeZone(input.cookie)) return { timeZone: input.cookie, isFallbackUtc: false };
  if (isValidTimeZone(input.env)) return { timeZone: input.env, isFallbackUtc: false };
  return { timeZone: FALLBACK_TIMEZONE, isFallbackUtc: true };
}
