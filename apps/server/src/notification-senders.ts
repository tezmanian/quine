import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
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

// ---- Minimaler SMTP-Client (EHLO, STARTTLS, AUTH PLAIN, eine Nachricht) ------------------------------------------------------

class SmtpError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

class Reader {
  private buf = "";
  private waiter: ((r: { code: number; last: boolean; text: string }) => void) | undefined;
  private readonly queue: { code: number; last: boolean; text: string }[] = [];
  private failure: SmtpError | undefined;
  private failWaiter: ((e: SmtpError) => void) | undefined;

  constructor(private socket: Socket) {
    this.attach(socket);
  }

  attach(socket: Socket): void {
    this.socket = socket;
    socket.on("data", (d: Buffer) => this.onData(d.toString("latin1")));
    socket.on("error", () => this.fail(new SmtpError("smtp_error")));
    socket.on("close", () => this.fail(new SmtpError("smtp_error")));
    socket.on("timeout", () => this.fail(Object.assign(new SmtpError("timeout"), { code: "timeout" })));
  }

  private fail(e: SmtpError): void {
    this.failure ??= e;
    this.failWaiter?.(this.failure);
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) continue;
      const reply = { code: Number(m[1]), last: m[2] === " ", text: m[3] as string };
      if (this.waiter) {
        const w = this.waiter;
        this.waiter = undefined;
        w(reply);
      } else this.queue.push(reply);
    }
  }

  private line(): Promise<{ code: number; last: boolean; text: string }> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiter = resolve;
      this.failWaiter = reject;
    });
  }

  /** Eine vollständige Antwort (auch mehrzeilig): Code und die Texte der Zeilen */
  async reply(): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    for (;;) {
      const l = await this.line();
      lines.push(l.text);
      if (l.last) return { code: l.code, lines };
    }
  }
}

const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64");

/** Nachricht im Format RFC 5322: Kopfzeilen ASCII (Betreff als Base64-Wort), Text als UTF-8 in Base64 */
export function mimeMessage(mail: Mail, date: Date, host: string): string {
  const wrap = (s: string): string => s.replace(/(.{76})/g, "$1\r\n");
  return [
    `From: ${mail.from}`,
    `To: ${mail.to.join(", ")}`,
    `Subject: =?UTF-8?B?${b64(mail.subject.replace(/[\r\n]+/g, " "))}?=`,
    `Date: ${date.toUTCString().replace("GMT", "+0000")}`,
    `Message-ID: <${date.getTime().toString(36)}.${Math.random().toString(36).slice(2)}@${host.replace(/[^A-Za-z0-9.-]/g, "")}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    wrap(b64(mail.text)),
  ].join("\r\n");
}

export const smtpTransport: MailTransport = async (config, mail, timeoutMs) => {
  let socket: Socket = config.secure === "tls" ? tlsConnect({ host: config.host, port: config.port, servername: config.host }) : netConnect({ host: config.host, port: config.port });
  socket.setTimeout(timeoutMs);
  const reader = new Reader(socket);
  const expect = async (ok: readonly number[]): Promise<string[]> => {
    const r = await reader.reply();
    if (!ok.includes(r.code)) throw new SmtpError(`smtp_${r.code}`);
    return r.lines;
  };
  const send = (line: string): void => void socket.write(`${line}\r\n`);
  try {
    await expect([220]);
    send(`EHLO quine`);
    let caps = (await expect([250])).map((l) => l.toUpperCase());
    if (config.secure === "starttls") {
      if (!caps.some((c) => c.startsWith("STARTTLS"))) throw new SmtpError("smtp_error");
      send("STARTTLS");
      await expect([220]);
      const plain = socket;
      plain.removeAllListeners("data");
      socket = tlsConnect({ socket: plain, servername: config.host });
      socket.setTimeout(timeoutMs);
      reader.attach(socket);
      send("EHLO quine");
      caps = (await expect([250])).map((l) => l.toUpperCase());
    }
    if (config.user !== undefined && config.user !== "") {
      // Zugangsdaten nie unverschlüsselt senden (außer ausdrücklich `none`, etwa zu einem lokalen Relay)
      send(`AUTH PLAIN ${b64(`\0${config.user}\0${config.password ?? ""}`)}`);
      await expect([235]);
    }
    send(`MAIL FROM:<${mail.from}>`);
    await expect([250]);
    for (const to of mail.to) {
      send(`RCPT TO:<${to}>`);
      await expect([250, 251]);
    }
    send("DATA");
    await expect([354]);
    socket.write(`${mimeMessage(mail, new Date(), config.host).replace(/^\./gm, "..")}\r\n.\r\n`);
    await expect([250]);
    send("QUIT");
  } finally {
    socket.destroy();
  }
};
