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

/** Gruppen der Zustände für Farbe und Chip (Board und Aufgabenseite benutzen dieselbe Zuordnung). */
export type StatusGroup = "plan" | "wait" | "run" | "review" | "done" | "error" | "prio0";

const GROUP_OF: Record<TaskStatus, StatusGroup> = {
  new: "plan",
  triage: "plan",
  "waiting-for-info": "wait",
  planning: "plan",
  "awaiting-approval": "wait",
  approved: "wait",
  queued: "run",
  running: "run",
  "in-review": "review",
  rejected: "error",
  done: "done",
  failed: "error",
  cancelled: "plan",
};

/** Punktfarbe je Gruppe. Planung (`#A1A1AA`) nur als Punkt oder Rand, nie als Textfarbe auf Weiß. */
export const GROUP_COLOR: Record<StatusGroup, string> = {
  plan: "#A1A1AA",
  wait: "#D97706",
  run: "#2563EB",
  review: "#7C3AED",
  done: "#16A34A",
  error: "#B91C1C",
  prio0: "#B91C1C",
};

/** Chip-Paare (Hintergrund/Text), mindestens 4,5:1. */
export const GROUP_CHIP: Record<StatusGroup, { background: string; color: string }> = {
  plan: { background: "#F4F4F5", color: "#3F3F46" },
  wait: { background: "#FEF3C7", color: "#92400E" },
  run: { background: "#DBEAFE", color: "#1E40AF" },
  review: { background: "#EDE9FE", color: "#5B21B6" },
  done: { background: "#DCFCE7", color: "#166534" },
  error: { background: "#FEE2E2", color: "#991B1B" },
  prio0: { background: "#FFEDD5", color: "#9A3412" },
};

/** Gruppe eines Zustands; Unbekanntes fällt auf „Plan“ zurück. */
export function statusGroup(status: string): StatusGroup {
  return (GROUP_OF as Record<string, StatusGroup>)[status] ?? "plan";
}

/** Farbe des Statuspunkts. */
export const statusColor = (status: string): string => GROUP_COLOR[statusGroup(status)];

/** Hintergrund und Text des Status-Chips. */
export const statusChip = (status: string): { background: string; color: string } => GROUP_CHIP[statusGroup(status)];

/** Kontrastverhältnis zweier `#RRGGBB`-Farben (WCAG 2.x). */
export function contrastRatio(a: string, b: string): number {
  const lum = (hex: string): number => {
    const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const [r, g, bl] = channels.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
