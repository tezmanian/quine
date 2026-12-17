import type { AutomationFindingView, AutomationFormatName, AutomationInputBody, AutomationRunView, AutomationSeverity, AutomationTriggerView } from "./types";

/**
 * Hilfen für die Automatisierungen (Entscheidung 0047, Baustein C). Nur reine Funktionen; fremder Text (Befehl, Ausgabe, Gründe) wird hier nie
 * als HTML behandelt.
 */

export const AUTOMATION_FORMAT_NAMES: readonly AutomationFormatName[] = ["composer-audit", "npm-audit", "osv"];
export const MIN_TIMEOUT_MINUTES = 1;
export const MAX_TIMEOUT_MINUTES = 120;
export const DEFAULT_TIMEOUT_MINUTES = 10;

/** Schweregrade vom schwersten zum leichtesten */
const SEVERITY_ORDER: readonly AutomationSeverity[] = ["critical", "high", "moderate", "low"];

/** Textschlüssel des Auslösers (`automations.trigger.<…>`) */
export const triggerKey = (trigger: AutomationTriggerView): "daily" | "weekly" | "afterMerge" => (trigger.kind === "after-merge" ? "afterMerge" : trigger.every);

/** Formularwert `daily`, `weekly` oder `after-merge` → Auslöser; alles andere ist ungültig */
export function triggerFromForm(value: string): AutomationTriggerView | undefined {
  if (value === "daily" || value === "weekly") return { kind: "schedule", every: value };
  if (value === "after-merge") return { kind: "after-merge" };
  return undefined;
}

/** Umkehrung für das Formular */
export const triggerFormValue = (trigger: AutomationTriggerView): string => (trigger.kind === "after-merge" ? "after-merge" : trigger.every);

export type FormProblem = "name" | "command" | "trigger" | "format" | "timeout";

/**
 * Formularwerte → Eingabe für den Server. Der Typ ist zum Start immer `audit`. Ein leeres Zeitlimit lässt das Feld weg (Standard des Typs).
 * Ein Problem wird vor dem Aufruf gemeldet; `enabled` wird nie mitgeschickt (Standard aus beim Anlegen).
 */
export function inputFromForm(get: (key: string) => string): { body: AutomationInputBody; problem?: undefined } | { body?: undefined; problem: FormProblem } {
  const name = get("name").trim();
  if (name === "") return { problem: "name" };
  const command = get("command").trim();
  if (command === "") return { problem: "command" };
  const trigger = triggerFromForm(get("trigger"));
  if (trigger === undefined) return { problem: "trigger" };
  const format = get("format");
  if (!AUTOMATION_FORMAT_NAMES.includes(format as AutomationFormatName)) return { problem: "format" };
  const rawTimeout = get("timeoutMinutes").trim();
  let timeoutMinutes: number | undefined;
  if (rawTimeout !== "") {
    if (!/^\d+$/.test(rawTimeout)) return { problem: "timeout" };
    timeoutMinutes = Number(rawTimeout);
    if (timeoutMinutes < MIN_TIMEOUT_MINUTES || timeoutMinutes > MAX_TIMEOUT_MINUTES) return { problem: "timeout" };
  }
  return { body: { name, type: "audit", trigger, command, format: format as AutomationFormatName, ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }) } };
}

/** Befunde nach Schweregrad (schwerste zuerst), dann Paket und Advisory-ID; die Eingabe bleibt unverändert */
export function sortFindings(findings: readonly AutomationFindingView[]): AutomationFindingView[] {
  const rank = (s: string): number => {
    const i = SEVERITY_ORDER.indexOf(s as AutomationSeverity);
    return i === -1 ? SEVERITY_ORDER.length : i;
  };
  return [...findings].sort((a, b) => rank(a.severity) - rank(b.severity) || a.package.localeCompare(b.package) || a.advisoryId.localeCompare(b.advisoryId));
}

/** Dauer lesbar: `850 ms`, `12 s`, `3 min 5 s` */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "–";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest === 0 ? `${m} min` : `${m} min ${rest} s`;
}

/** `2026-12-12T10:15:00.000Z` → `2026-12-12 10:15` */
export const formatTime = (iso: string): string => iso.slice(0, 16).replace("T", " ");

/** Farbklasse des Status; „nicht ausgeführt“ ist auffällig (nie wie ein sauberer Lauf) */
export function statusClass(status: AutomationRunView["status"]): string {
  if (status === "ok") return "border-green-600 text-green-800";
  if (status === "error") return "border-red-600 text-red-800";
  return "border-amber-600 bg-amber-50 text-amber-900";
}

/** Abbildung eines Serverfehlers auf den Textschlüssel `automations.error.<…>` */
export function errorKey(status: number, code: string): string {
  if (status === 400) return "invalid";
  if (status === 403) return "forbidden";
  if (status === 404) return "notFound";
  if (status === 429) return "rateLimited";
  if (status === 409) {
    const known: Record<string, string> = {
      automation_disabled: "disabled",
      automation_name_taken: "nameTaken",
      automation_running: "running",
      automations_disabled: "projectDisabled",
      too_many_automations: "tooMany",
    };
    return known[code] ?? "conflict";
  }
  return "failed";
}
