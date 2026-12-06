/**
 * Beendet den Prozess, ohne laufende Handles hart abzuschneiden.
 *
 * `process.exit()` direkt nach Netzwerk- oder Kindprozess-Arbeit lässt Node unter Windows mit
 * `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c` abstürzen (offene
 * keep-alive-Verbindungen von fetch, gerade geschlossene Pipes). Deshalb: Exitcode setzen und Node
 * selbst enden lassen, sobald nichts mehr offen ist. Hält doch noch etwas den Prozess am Leben, greift
 * nach `graceMs` das harte Ende (dann sind die Handles längst geschlossen).
 */
export function exitWhenIdle(code: number, graceMs = 10_000): void {
  process.exitCode = code;
  const timer = setTimeout(() => process.exit(code), graceMs);
  timer.unref();
}
