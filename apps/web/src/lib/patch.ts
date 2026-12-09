import type { Format } from "@/i18n/format";
import type { RunView } from "./types";

/** Dateiname des Downloads, wie der Server ihn setzt (`quine-<taskId>-<runId>.patch`). Nur sichere Zeichen. */
export function patchFileName(taskId: string, runId: string): string {
  const safe = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_");
  return `quine-${safe(taskId)}-${safe(runId)}.patch`;
}

/** Größe für Menschen: „512 B“, „1,5 kB“, „2,3 MB“ (englisch „1.5 kB“). */
export function formatBytes(bytes: number, format: Format): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  const num = (v: number): string => format.number(v, 1);
  if (bytes < 1024 * 1024) return `${num(bytes / 1024)} kB`;
  return `${num(bytes / (1024 * 1024))} MB`;
}

/** Der Patch wird nur bei gescheiterten Läufen angeboten, die einen haben. */
export function showsPatch(run: Pick<RunView, "status" | "patch">): boolean {
  return run.status === "failed" && run.patch !== null && run.patch !== undefined;
}

/** Kurze Anleitung: Der Patch enthält Commits (`git am`) oder nur offene Änderungen (`git apply`). */
export function patchInstructions(fileName: string): { am: string; apply: string } {
  return { am: `git am ${fileName}`, apply: `git apply ${fileName}` };
}
