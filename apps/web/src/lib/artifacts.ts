/** Hilfen für die Anzeige der Artefakte eines Laufs. Alles rein, damit es ohne Browser testbar ist. */

/** Dateiname des ZIP, wie der Server ihn setzt (`quine-<taskId>-<runId>-artifacts.zip`). Nur sichere Zeichen. */
export function artifactsZipName(taskId: string, runId: string): string {
  const safe = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");
  return `quine-${safe(taskId)}-${safe(runId)}-artifacts.zip`;
}

/** Letztes Segment des Pfads (Vorschlag für den Dateinamen des Downloads) */
export function artifactBaseName(path: string): string {
  return path.split("/").pop() || "artifact";
}

/** Link zum Download einer Datei; der Pfad steht im Query, nie im Routenpfad */
export function artifactFileHref(runId: string, path: string): string {
  return `/api/runs/${encodeURIComponent(runId)}/artifacts/file?path=${encodeURIComponent(path)}`;
}

/** Aktive Inhalte (HTML, SVG, XML, JS): nur als Download, nie im Browser dargestellt */
export function isActiveContent(path: string): boolean {
  return /\.(html?|xhtml|svg|xml|js|mjs)$/i.test(path);
}
