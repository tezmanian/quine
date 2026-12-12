import { createTransport } from "nodemailer";
import { nonPublicReason } from "./mcp-network.js";
import { EVENT_LABEL, type NotificationMessage } from "./notification-format.js";
import { URGENT_EVENTS } from "./notification-store.js";

/**
 * Senden einer Nachricht an ein Ziel (webhook, ntfy, email). Die Eingabe sind schon aufgelöste Werte (Geheimnisse aus dem Tresor);
 * sie werden nie geloggt und kommen nie in ein Ergebnis. Das Ergebnis ist nur ein Code, nie ein Antworttext des Ziels.
 *
 * Netzwerkschutz: nur https (http nur bei intern markierten Zielen), keine privaten oder lokalen Ziele ohne Markierung `internal`,
 * Umleitungen werden nie verfolgt, Zeitlimit 10 s, höchstens 2 Versuche (nur bei Netzwerkfehler, Zeitlimit, 429 und 5xx).
 */

export const SEND_TIMEOUT_MS = 10_000;
export const MAX_ATTEMPTS = 2;

export type SendCode = "ok" | "secrets" | "blocked" | "invalid" | "redirect" | "timeout" | "network" | "unconfigured" | `http_${number}` | `smtp_${number}` | "smtp_error";
export interface SendResult {
  ok: boolean;
  code: SendCode;
}

export interface ResolvedTarget {
  kind: "webhook" | "ntfy" | "email";
  /** webhook: Adresse; ntfy: Server (Standard https://ntfy.sh) */
  url?: string;
  topic?: string;
  token?: string;
  to?: readonly string[];
  internal: boolean;
}

export interface SmtpConfig {
  host: string;
  port: number;
  user?: string;
  password?: string;
  from: string;
  /** `tls`: verschlüsselt von Beginn an; `starttls`: Pflicht-Upgrade; `none`: unverschlüsselt (nur für lokale Relays) */
  secure: "tls" | "starttls" | "none";
}

export interface Mail {
  from: string;
  to: readonly string[];
  subject: string;
  text: string;
}

export type MailTransport = (config: SmtpConfig, mail: Mail, timeoutMs: number) => Promise<void>;

export interface SenderDeps {
  quineHosts: readonly string[];
  smtp?: SmtpConfig | undefined;
  transport?: MailTransport;
  fetch?: typeof fetch;
  timeoutMs?: number;
  /** Wartezeit zwischen den Versuchen (für Tests 0) */
  retryDelayMs?: number;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Prüft die Zieladresse; `undefined` = in Ordnung */
export function checkUrl(raw: string, internal: boolean, quineHosts: readonly string[]): SendCode | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "invalid";
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && internal)) return "blocked";
  if (url.username !== "" || url.password !== "") return "blocked";
  if (!internal && nonPublicReason(url.hostname, quineHosts) !== undefined) return "blocked";
  return undefined;
}

/** Text für Ziele ohne Struktur (Slack, Discord, Teams): Titel, Text, Link */
export function plainText(m: NotificationMessage): string {
  return [m.title, m.text, m.link].filter((p): p is string => p !== undefined && p !== "").join("\n");
}

export function webhookPayload(m: NotificationMessage): Record<string, unknown> {
  const text = plainText(m);
  return {
    // `text` (Slack, Teams, Mattermost) und `content` (Discord) tragen denselben Text; der Rest ist strukturiert
    text,
    content: text,
    event: m.event,
    eventLabel: EVENT_LABEL[m.event],
    project: m.projectId,
    title: m.title,
    message: m.text,
    ...(m.taskId === undefined ? {} : { taskId: m.taskId }),
    ...(m.link === undefined ? {} : { link: m.link }),
    ...(m.more === undefined ? {} : { more: m.more }),
  };
}

export function ntfyPayload(topic: string, m: NotificationMessage): Record<string, unknown> {
  const urgent = URGENT_EVENTS.includes(m.event) || m.event === "run-failed";
  return { topic, title: m.title, message: m.text === "" ? m.title : m.text, priority: urgent ? 4 : 3, ...(m.link === undefined ? {} : { click: m.link }) };
}

async function post(url: string, body: unknown, headers: Record<string, string>, deps: SenderDeps): Promise<SendCode> {
  const doFetch = deps.fetch ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? SEND_TIMEOUT_MS);
  try {
    const res = await doFetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "manual", signal: controller.signal });
    // Die Antwort wird nie gelesen
    void res.body?.cancel().catch(() => undefined);
    if (res.status >= 200 && res.status < 300) return "ok";
    if (res.status >= 300 && res.status < 400) return "redirect";
    return `http_${res.status}`;
  } catch (error) {
    return controller.signal.aborted || (error as { name?: string }).name === "AbortError" ? "timeout" : "network";
  } finally {
    clearTimeout(timer);
  }
}

const retryable = (code: SendCode): boolean => code === "timeout" || code === "network" || code === "http_429" || (code.startsWith("http_5") && code.length === 8);

async function withRetries(run: () => Promise<SendCode>, deps: SenderDeps): Promise<SendResult> {
  let code: SendCode = "network";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    code = await run();
    if (code === "ok" || !retryable(code) || attempt === MAX_ATTEMPTS) break;
    await sleep(deps.retryDelayMs ?? 1000);
  }
  return { ok: code === "ok", code };
}

/** Sendet eine Nachricht; wirft nie */
export async function sendNotification(target: ResolvedTarget, message: NotificationMessage, deps: SenderDeps): Promise<SendResult> {
  try {
    if (target.kind === "webhook") {
      if (target.url === undefined) return { ok: false, code: "invalid" };
      const blocked = checkUrl(target.url, target.internal, deps.quineHosts);
      if (blocked !== undefined) return { ok: false, code: blocked };
      const url = target.url;
      return await withRetries(() => post(url, webhookPayload(message), target.token === undefined ? {} : { authorization: target.token }, deps), deps);
    }
    if (target.kind === "ntfy") {
      if (target.topic === undefined) return { ok: false, code: "invalid" };
      const server = (target.url ?? "https://ntfy.sh").replace(/\/+$/, "");
      const blocked = checkUrl(server, target.internal, deps.quineHosts);
      if (blocked !== undefined) return { ok: false, code: blocked };
      const body = ntfyPayload(target.topic, message);
      return await withRetries(() => post(`${server}/`, body, target.token === undefined ? {} : { authorization: `Bearer ${target.token}` }, deps), deps);
    }
    return await sendMail(target, message, deps);
  } catch {
    return { ok: false, code: "network" };
  }
}

async function sendMail(target: ResolvedTarget, message: NotificationMessage, deps: SenderDeps): Promise<SendResult> {
  if (deps.smtp === undefined) return { ok: false, code: "unconfigured" };
  const to = target.to ?? [];
  if (to.length === 0 || [...to, deps.smtp.from].some((a) => /[\r\n<>,;"]/.test(a))) return { ok: false, code: "invalid" };
  const mail: Mail = { from: deps.smtp.from, to, subject: message.title, text: plainText(message) };
  const transport = deps.transport ?? smtpTransport;
  const smtp = deps.smtp;
  return withRetries(async () => {
    try {
      await transport(smtp, mail, deps.timeoutMs ?? SEND_TIMEOUT_MS);
      return "ok";
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return code === "timeout" ? "timeout" : typeof code === "string" && /^smtp_\d{3}$/.test(code) ? (code as SendCode) : "smtp_error";
    }
  }, deps);
}

// ---- SMTP über nodemailer ----------------------------------------------------------------------------------------------------

/** Fehler von nodemailer werden zu einem Code ohne Text (Meldungen können Host, Adresse oder Antworttexte des Servers enthalten) */
function smtpErrorCode(error: unknown): string {
  const e = error as { code?: unknown; responseCode?: unknown };
  if (typeof e.responseCode === "number" && e.responseCode >= 100 && e.responseCode <= 599) return `smtp_${e.responseCode}`;
  if (e.code === "ETIMEDOUT") return "timeout";
  return "smtp_error";
}

export const smtpTransport: MailTransport = async (config, mail, timeoutMs) => {
  const transporter = createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure === "tls",
    requireTLS: config.secure === "starttls",
    ignoreTLS: config.secure === "none",
    ...(config.user !== undefined && config.user !== "" && config.password !== undefined && config.password !== "" ? { auth: { user: config.user, pass: config.password } } : {}),
    connectionTimeout: timeoutMs,
    greetingTimeout: timeoutMs,
    socketTimeout: timeoutMs,
    tls: { rejectUnauthorized: true },
    disableFileAccess: true,
    disableUrlAccess: true,
    name: "quine",
  });
  try {
    await transporter.sendMail({ from: mail.from, to: [...mail.to], subject: mail.subject.replace(/[\r\n]+/g, " "), text: mail.text });
  } catch (error) {
    // Nie die Meldung weiterreichen: nur ein Code
    throw Object.assign(new Error("smtp"), { code: smtpErrorCode(error) });
  } finally {
    transporter.close();
  }
};
