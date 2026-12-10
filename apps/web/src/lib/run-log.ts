/** Dateiname des Log-Downloads, wie der Server ihn setzt (`quine-<taskId>-<runId>.log.txt`). Nur sichere Zeichen. */
export function logFileName(taskId: string, runId: string): string {
  const safe = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");
  return `quine-${safe(taskId)}-${safe(runId)}.log.txt`;
}
