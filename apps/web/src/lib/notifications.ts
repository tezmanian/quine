/** Benachrichtigungsziele (Server: `apps/server/src/notification-store.ts`); reine Funktionen für Formular und Anzeige. */

export const NOTIFICATION_EVENTS = ["plan-awaiting", "question-open", "run-failed", "pr-ready", "merged", "limit-reached", "worker-offline"] as const;
export type NotificationEventName = (typeof NOTIFICATION_EVENTS)[number];
export const NOTIFICATION_KINDS = ["webhook", "ntfy", "email"] as const;
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotificationTargetView {
  id: string;
  name: string;
  kind: NotificationKind;
  url?: string;
  topic?: string;
  token?: string;
  to?: string[];
  events: NotificationEventName[];
  enabled: boolean;
  internal: boolean;
  quiet?: { from: string; to: string; tz: string; urgent: boolean };
}

export interface NotificationsView {
  projectId: string;
  targets: NotificationTargetView[];
  limit: number;
  events: NotificationEventName[];
  emailConfigured: boolean;
}

/** Ergebnis des Testknopfs: nur ein Code, nie ein Antworttext der Gegenseite */
export interface NotificationTestResult {
  ok: boolean;
  code: string;
}

/** Eingabe eines Geheimnisnamens → Verweis `secret:<name>` (ein schon vorhandenes Präfix bleibt) */
export function secretRef(input: string): string {
  const v = input.trim();
  if (v === "") return "";
  return v.startsWith("secret:") ? v : `secret:${v}`;
}

/** Name hinter dem Verweis (für die Anzeige im Formular) */
export const secretNameOf = (ref: string | undefined): string => (ref?.startsWith("secret:") ? ref.slice(7) : (ref ?? ""));

/** Kennung aus dem Namen: Kleinbuchstaben, Ziffern und `-`, höchstens 40 Zeichen */
export function suggestTargetId(name: string, taken: readonly string[]): string {
  const base = name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 34) || "ziel";
  let id = base;
  for (let i = 2; taken.includes(id); i++) id = `${base}-${i}`;
  return id;
}

const HH_MM = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Baut den Body für `PUT .../notifications/:id` aus den Feldern des Formulars; `error` nennt den Schlüssel der Fehlermeldung */
export function targetBodyFromForm(get: (key: string) => string | undefined, events: readonly string[]): { body: Record<string, unknown>; error?: string } {
  const kind = get("kind") as NotificationKind | undefined;
  if (!kind || !(NOTIFICATION_KINDS as readonly string[]).includes(kind)) return { body: {}, error: "invalid" };
  const name = (get("name") ?? "").trim();
  if (name === "") return { body: {}, error: "nameMissing" };
  const body: Record<string, unknown> = {
    name,
    kind,
    events: NOTIFICATION_EVENTS.filter((e) => events.includes(e)),
    enabled: get("enabled") === "on",
    internal: get("internal") === "on",
  };
  if (kind === "webhook") {
    body["url"] = secretRef(get("url") ?? "");
    if ((get("token") ?? "").trim() !== "") body["token"] = secretRef(get("token") ?? "");
  } else if (kind === "ntfy") {
    const server = (get("url") ?? "").trim();
    if (server !== "") body["url"] = server;
    const topic = (get("topic") ?? "").trim();
    body["topic"] = topic;
    if ((get("token") ?? "").trim() !== "") body["token"] = secretRef(get("token") ?? "");
  } else {
    body["to"] = (get("to") ?? "").split(/[\s,;]+/).filter((a) => a !== "");
  }
  const from = (get("quietFrom") ?? "").trim();
  const to = (get("quietTo") ?? "").trim();
  if (from !== "" || to !== "") {
    if (!HH_MM.test(from) || !HH_MM.test(to)) return { body, error: "quietInvalid" };
    body["quiet"] = { from, to, tz: (get("quietTz") ?? "").trim() || "UTC", urgent: get("quietUrgent") === "on" };
  }
  return { body };
}

/** Bezeichnung des Codes des Testknopfs (`notifications.test.<code>`; unbekannte Codes zeigen den Code selbst) */
export const testCodeKey = (code: string): string => (/^(http|smtp)_\d+$/.test(code) ? `notifications.test.${code.split("_")[0]}` : `notifications.test.${code}`);
