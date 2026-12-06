import type { TaskStatus } from "@quine/plugin-sdk";

/** Deutsche Namen der Zustände einer Aufgabe. Status wird immer als Text gezeigt, nie nur als Farbe. */
export const STATUS_LABELS: Record<TaskStatus, string> = {
  new: "Neu",
  triage: "Einordnung",
  "waiting-for-info": "Wartet auf Angaben",
  planning: "Wird geplant",
  "awaiting-approval": "Plan wartet auf Freigabe",
  approved: "Freigegeben, wartet auf Start",
  queued: "In der Warteschlange",
  running: "Läuft",
  "in-review": "In Prüfung",
  rejected: "Plan abgelehnt",
  done: "Erledigt",
  failed: "Fehlgeschlagen",
  cancelled: "Abgebrochen",
};

export function statusLabel(status: string): string {
  return (STATUS_LABELS as Record<string, string>)[status] ?? status;
}

/** Zustände ohne Weg zurück (außer `failed`, das sich mit „Erneut versuchen“ verlassen lässt). */
export const FINAL_STATUSES: readonly string[] = ["done", "cancelled"];

export const AUTOMATION_LABELS = {
  suggest: "Vorschlag (Freigabe und Start von Hand)",
  "semi-auto": "Halbautomatisch (Freigabe von Hand, Start automatisch)",
  autopilot: "Autopilot (ohne Freigabe)",
} as const;

export type Automation = keyof typeof AUTOMATION_LABELS;

export const RUN_STATUS_LABELS: Record<string, string> = {
  queued: "wartet",
  running: "läuft",
  succeeded: "erfolgreich",
  failed: "fehlgeschlagen",
  cancelled: "abgebrochen",
  "limit-paused": "pausiert (Abo-Limit)",
};

export const PHASE_LABELS: Record<string, string> = {
  analyze: "Analyse",
  plan: "Planung",
  build: "Umsetzung",
  check: "Prüfung",
  review: "Review",
};
