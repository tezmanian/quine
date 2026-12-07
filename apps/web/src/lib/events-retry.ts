/** Close-Code des Servers, wenn die Sitzung der Live-Verbindung endet (abgemeldet, gesperrt, abgelaufen). */
export const SESSION_ENDED_CODE = 4401;

/** Eine Verbindung, die so lange stand, gilt als stabil: Der Zähler der Wiederholungen beginnt von vorn. */
export const STABLE_MS = 10_000;

/** Wartezeit nach `attempt` vergeblichen Versuchen: 1, 2, 4, 8, 16, 32, dann höchstens 30 s. */
export const backoffMs = (attempt: number): number => Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));

/** Antwort der Ticket-Route: 401 = keine gültige Sitzung mehr, Wiederholen hilft nicht. */
export const shouldStopOnTicketStatus = (status: number): boolean => status === 401;

/**
 * Was nach dem Schließen einer Verbindung geschieht. Die Wartezeit ist nie 0, damit auch ein Server, der immer wieder
 * sofort schließt, keinen Verbindungssturm auslöst. Schließt der Server wegen des Sitzungsendes (4401), genügt eine feste,
 * kurze Wartezeit: Das nächste Ticket entscheidet (401 = aufhören); nur bei wiederholtem Schließen wächst die Wartezeit.
 */
export function afterClose(input: { code: number; attempt: number; livedMs: number }): { attempt: number; delayMs: number } {
  const attempt = input.livedMs >= STABLE_MS ? 0 : input.attempt;
  const delayMs = input.code === SESSION_ENDED_CODE && attempt < 3 ? 1000 : backoffMs(attempt);
  return { attempt: attempt + 1, delayMs };
}
