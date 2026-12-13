import { redactTokenPatterns } from "./agents.js";
import type { NotificationEvent } from "./notification-store.js";

/**
 * Inhalt einer Benachrichtigung: nur Metadaten (Titel der Aufgabe, Projekt, Ereignis, Link), nie Prompts, Logs oder Diffs.
 * Fremder Text (Ticket-Titel, Fehlertext, PR-Titel) wird geschwärzt, entschärft und gekürzt; Geheimnisse (Tresorwerte, bekannte
 * Zugangsdaten, Token-Muster, Bearer) werden zu `***`. Reine Funktionen.
 */

export const MAX_FOREIGN_TEXT = 200;
const ZWSP = "​";

export interface NotificationMessage {
  event: NotificationEvent;
  projectId: string;
  /** Betreff: Ereignis und Projekt */
  title: string;
  /** Text in einer Zeile: Aufgabe und Grund */
  text: string;
  link?: string;
  taskId?: string;
  /** Zusammengefasste unterdrückte Nachrichten („+N weitere“) */
  more?: number;
}

export const EVENT_LABEL: Record<NotificationEvent, string> = {
  "plan-awaiting": "Plan wartet auf Freigabe",
  "question-open": "Rückfrage offen",
  "run-failed": "Lauf fehlgeschlagen",
  "pr-ready": "Pull Request bereit zum Merge",
  merged: "Gemergt",
  "limit-reached": "Limit erreicht",
  "worker-offline": "Worker offline",
};

/** Ersetzt bekannte Geheimnisse, Token-Muster, Bearer-Werte und Zugangsdaten in Adressen durch `***` */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) if (secret.length >= 4) out = out.split(secret).join("***");
  out = redactTokenPatterns(out);
  out = out.replace(/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi, "$1 ***");
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
  out = out.replace(/([?&](?:token|key|api_?key|access_token|secret|password)=)[^\s&]+/gi, "$1***");
  return out;
}

/**
 * Fremden Text für eine Nachricht aufbereiten: erst schwärzen (damit ein Geheimnis nie halb übrig bleibt), dann Steuerzeichen,
 * HTML/Slack-Markup, Markdown-Links und Erwähnungen entschärfen, kürzen und noch einmal schwärzen.
 */
export function foreignText(text: string, secrets: readonly string[], max = MAX_FOREIGN_TEXT): string {
  let out = redact(text, secrets);
  out = out
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]+/g, " ")
    .replace(/</g, "‹")
    .replace(/>/g, "›")
    .replace(/&/g, "＆")
    .replace(/\]\(/g, `]${ZWSP}(`)
    .replace(/@/g, `@${ZWSP}`)
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > max) out = `${out.slice(0, max - 1)}…`;
  return redact(out, secrets);
}

export interface FormatInput {
  event: NotificationEvent;
  project: { id: string; name: string };
  task?: { id: string; title: string };
  /** Grund oder Fehlertext, PR-Titel (fremder Text) */
  detail?: string;
  /** Kennung des Workers (bei `worker-offline`) */
  worker?: string;
}

export interface FormatContext {
  webPublicUrl: string;
  secrets: readonly string[];
}

/** Baut die Nachricht; der Link zeigt auf die Aufgabe (oder die Warteschlange bei Worker-Ereignissen) */
export function buildMessage(input: FormatInput, ctx: FormatContext): NotificationMessage {
  const base = ctx.webPublicUrl.replace(/\/+$/, "");
  const project = foreignText(input.project.name, ctx.secrets, 80);
  const parts: string[] = [];
  if (input.task) parts.push(foreignText(input.task.title, ctx.secrets));
  if (input.worker !== undefined) parts.push(`Worker ${foreignText(input.worker, ctx.secrets, 60)}`);
  if (input.detail !== undefined && input.detail.trim() !== "") parts.push(foreignText(input.detail, ctx.secrets));
  const link = input.task ? `${base}/tasks/${encodeURIComponent(input.task.id)}` : input.event === "worker-offline" ? `${base}/workers` : `${base}/projects/${encodeURIComponent(input.project.id)}`;
  return {
    event: input.event,
    projectId: input.project.id,
    title: `${EVENT_LABEL[input.event]} · ${project}`,
    text: parts.join(" – "),
    link,
    ...(input.task ? { taskId: input.task.id } : {}),
  };
}

/** Text mit Zusatz „+N weitere“ */
export function withMore(message: NotificationMessage, more: number): NotificationMessage {
  return more > 0 ? { ...message, more, text: `${message.text} (+${more} weitere)`.trim() } : message;
}

/** Zusammenfassung mehrerer in der Ruhezeit gesammelter Nachrichten */
export function digestMessage(projectId: string, projectName: string, items: readonly NotificationMessage[], secrets: readonly string[], webPublicUrl: string): NotificationMessage {
  const counts = new Map<NotificationEvent, number>();
  for (const m of items) counts.set(m.event, (counts.get(m.event) ?? 0) + 1);
  const lines = [...counts].map(([e, n]) => `${EVENT_LABEL[e]}: ${n}`);
  return {
    event: items[0]?.event ?? "merged",
    projectId,
    title: `Zusammenfassung der Ruhezeit · ${foreignText(projectName, secrets, 80)}`,
    text: lines.join("; "),
    link: `${webPublicUrl.replace(/\/+$/, "")}/projects/${encodeURIComponent(projectId)}`,
    more: items.length,
  };
}
