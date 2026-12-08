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

/**
 * Die eine Regel „archiviert ja/nein“ für Board und Archiv: Der Zustand ist archivierbar, sein Schalter
 * (`board.archive.<status>`) an, und die Aufgabe steht länger als `board.archiveAfterDays` Tage darin (`updatedAt`;
 * 0 = sofort). Es gilt der Wert des Projekts der Aufgabe vor dem globalen.
 */
export function isArchived(task: Pick<Task, "status" | "projectId" | "updatedAt">, settings: ArchiveSettings, now: Date): boolean {
  if (!ARCHIVABLE.includes(task.status)) return false;
  const switchDef = SWITCHES.get(`board.archive.${task.status}`);
  if (!switchDef || !settings.resolve(switchDef, task.projectId).value) return false;
  const days = settings.resolve(DAYS, task.projectId).value;
  return days === 0 || now.getTime() - Date.parse(task.updatedAt) > days * DAY_MS;
}
