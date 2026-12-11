import type { Task, TaskStatus } from "@quine/plugin-sdk";
import { REGISTRY, type BoolSettingDef, type IntSettingDef } from "./settings.js";

const DAY_MS = 24 * 60 * 60_000;

/** Endzustände, die sich archivieren lassen; aktive Zustände nie. */
export const ARCHIVABLE: readonly TaskStatus[] = ["done", "failed", "cancelled", "rejected"];

/** Das Stück von `SettingsService`, das die Regel braucht (Werte stehen im Arbeitsspeicher, die Auflösung je Aufgabe ist billig). */
export interface ArchiveSettings {
  resolve(def: IntSettingDef, projectId?: string): { value: number };
  resolve(def: BoolSettingDef, projectId?: string): { value: boolean };
}

const DAYS = REGISTRY.find((e): e is IntSettingDef => e.key === "board.archiveAfterDays" && e.type === "int") as IntSettingDef;
const SWITCHES = new Map(REGISTRY.filter((e): e is BoolSettingDef => e.type === "bool" && e.key.startsWith("board.archive.")).map((e) => [e.key, e]));

/** Handeintrag einer Aufgabe (`TaskArchiveStore`): von Hand archiviert oder zurückgeholt. */
export type ManualArchive = { state: "archived" | "restored"; at: string; by: string; status?: string };

/** Zustände, in denen ein Handeintrag nie versteckt: aktiv oder vom Menschen abhängig. */
const NEVER_HIDDEN: readonly TaskStatus[] = ["queued", "running", "awaiting-approval", "in-review"];

/**
 * Gilt der Handeintrag `archived` noch? Nur, solange die Aufgabe nicht aktiv ist oder etwas vom Menschen braucht und (falls der Eintrag
 * den Status merkt) der Status unverändert ist. Einträge ohne `status` (alte Dateien) gelten bei allen anderen Zuständen weiter.
 */
export function manualArchiveHolds(task: Pick<Task, "status">, manual?: ManualArchive): boolean {
  if (manual?.state !== "archived") return false;
  if (NEVER_HIDDEN.includes(task.status)) return false;
  return manual.status === undefined || manual.status === task.status;
}

type ArchiveTask = Pick<Task, "status" | "projectId" | "updatedAt">;

/**
 * Die eine Regel „archiviert ja/nein“ für Board und Archiv: Von Hand archiviert gilt unabhängig vom Alter, solange der Status unverändert und nicht aktiv/menschenabhängig ist (`manualArchiveHolds`).
 * Sonst: Der Zustand ist archivierbar, sein Schalter (`board.archive.<status>`) an, und die Aufgabe steht länger als
 * `board.archiveAfterDays` Tage darin (`updatedAt`; 0 = sofort). Nach dem Zurückholen zählt die Frist ab
 * `max(updatedAt, zurückgeholt am)`, auch bei 0 Tagen (dann ab dem nächsten Moment).
 * Es gilt der Wert des Projekts der Aufgabe vor dem globalen.
 */
export function isArchived(task: ArchiveTask, settings: ArchiveSettings, now: Date, manual?: ManualArchive): boolean {
  if (manualArchiveHolds(task, manual)) return true;
  const end = autoArchiveEnd(task, settings, manual);
  return end !== undefined && now.getTime() > end;
}

/** Zeitpunkt (ms), nach dem die automatische Regel greift; `undefined`, wenn sie für die Aufgabe nie greift. */
function autoArchiveEnd(task: ArchiveTask, settings: ArchiveSettings, manual?: ManualArchive): number | undefined {
  if (!ARCHIVABLE.includes(task.status)) return undefined;
  const switchDef = SWITCHES.get(`board.archive.${task.status}`);
  if (!switchDef || !settings.resolve(switchDef, task.projectId).value) return undefined;
  const days = settings.resolve(DAYS, task.projectId).value;
  const restored = manual?.state === "restored" ? Date.parse(manual.at) : undefined;
  if (days === 0 && restored === undefined) return -Infinity;
  return Math.max(Date.parse(task.updatedAt), restored ?? 0) + days * DAY_MS;
}

/** Herkunft: von Hand (wann, wer) oder automatisch (Datum = Ende der Frist; bei 0 Tagen `updatedAt`). `undefined`, wenn nicht archiviert. */
export function archiveOrigin(task: ArchiveTask, settings: ArchiveSettings, now: Date, manual?: ManualArchive): { mode: "manual" | "auto"; at: string; by?: string } | undefined {
  if (manual && manualArchiveHolds(task, manual)) return { mode: "manual", at: manual.at, by: manual.by };
  if (!isArchived(task, settings, now, manual)) return undefined;
  const end = autoArchiveEnd(task, settings, manual) as number;
  return { mode: "auto", at: Number.isFinite(end) ? new Date(end).toISOString() : task.updatedAt };
}
