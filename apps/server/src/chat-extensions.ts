import { sanitizeLine, sanitizeText } from "./tracker-extensions.js";

/**
 * Gesprächs-Erweiterung für Chat-Plugins (Entscheidung 0042, Abschnitt 1).
 *
 * Sie liegt bewusst außerhalb des SDK (`packages/plugin-sdk` bleibt unverändert, Muster `trackerExtensions`): Ein Chat-Plugin setzt
 * `Notifier` und `TriggerSource` um und bietet diese Methoden zusätzlich an; der Server prüft sie mit `chatExtensions`. Fehlt eine
 * Fähigkeit (z. B. Buttons), ist die Funktion für den Dienst aus, kein Fehler. Aller Text aus dem Chat ist Fremdtext: Er wird gekürzt
 * und entschärft, bevor er irgendwohin geht, und nie als `/quine`-Befehl aus Ausgaben von Agenten gelesen.
 */

export interface ChatCapabilities {
  /** Antworten gehören zu einer Nachricht (Thread, Antwort-auf) */
  threads: boolean;
  /** Schaltflächen unter einer Nachricht (z. B. Freigeben) */
  buttons: boolean;
  /** Gesendete Nachrichten lassen sich ändern */
  edit: boolean;
  /** Dateien lassen sich senden */
  files: boolean;
}

export const NO_CHAT_CAPABILITIES: Readonly<ChatCapabilities> = Object.freeze({ threads: false, buttons: false, edit: false, files: false });

export interface ChatButton {
  /** `approve` oder `reject` */
  id: "approve" | "reject";
  label: string;
}

/** Eine Nachricht aus dem Chat (Antwort in einem Thread oder neue Nachricht) */
export interface ChatMessage {
  /** Kennung der Nachricht im Dienst, eindeutig je Dienst */
  id: string;
  /** Verweis auf die Nachricht (für `reply`) */
  ref: string;
  /** Verweis auf die Nachricht, auf die sie antwortet */
  replyTo?: string;
  sender: { id: string; name: string; bot: boolean };
  text: string;
  /** ISO-Zeit */
  at: string;
}

/** Ereignis aus dem Chat, das der Server verarbeitet (Nachricht oder Tastendruck) */
export interface ChatInbound extends Omit<ChatMessage, "at"> {
  /** Kennung des Dienstes, z. B. `telegram` (zugleich der Anbieter der Identität) */
  service: string;
  /** Kennung des Kanals (Chat, Gruppe) im Dienst */
  channel: string;
  /** Direktnachricht an den Bot */
  direct: boolean;
  /** Tastendruck statt Text: `ref` ist die Nachricht mit der Schaltfläche */
  button?: ChatButton["id"];
  at?: string;
}

export type ChatHandler = (event: ChatInbound) => Promise<void>;

/** Alle Zusatzmethoden sind optional; ein Plugin bietet an, was es kann. */
export interface ChatExtensions {
  /** Kennung des Dienstes (`telegram`); gilt zugleich als Anbieter der Identität */
  service?: string;
  capabilities?(): Promise<ChatCapabilities> | ChatCapabilities;
  /** Antwortet auf die Nachricht `threadRef`; liefert den Verweis der gesendeten Nachricht */
  reply?(threadRef: string, text: string, options?: { buttons?: readonly ChatButton[] }): Promise<{ ref: string }>;
  /** Antworten im Thread seit `since` (ISO-Zeit); Dienste ohne Abfrage liefern eine leere Liste */
  listReplies?(threadRef: string, since?: string): Promise<ChatMessage[]>;
  /** Meldet den Empfänger der eingehenden Ereignisse an (der Dienst fragt ab); `undefined` meldet ihn ab */
  onMessage?(handler: ChatHandler | undefined): void;
  /**
   * Eingang für Dienste, die per HTTPS-POST zustellen (Teams, Bot Framework). `authorization` ist der unveränderte Header; das Plugin
   * prüft das Token (fail closed). Wirft, wenn der Empfänger wirft (der Aufrufer antwortet dann 5xx, damit erneut zugestellt wird).
   */
  ingest?(activity: unknown, authorization: string | undefined): Promise<ChatIngestResult>;
}

/** Ergebnis von `ingest`; `reason` ist Text des Plugins und wird vom Server nie ausgegeben oder geloggt. */
export type ChatIngestResult = { status: "ok" | "ignored" | "no-handler" } | { status: "unauthorized"; reason?: string };

const METHODS = ["service", "capabilities", "reply", "listReplies", "onMessage", "ingest"] as const;
type MethodName = Exclude<(typeof METHODS)[number], "service">;

/** Type-Guard für eine einzelne Zusatzmethode */
export function hasChatMethod<K extends MethodName>(provider: unknown, name: K): provider is Required<Pick<ChatExtensions, K>> {
  return typeof provider === "object" && provider !== null && typeof (provider as Record<string, unknown>)[name] === "function";
}

export const SERVICE_PATTERN = /^[a-z][a-z0-9-]{0,30}$/;

/** Die vorhandenen Zusatzmethoden (an den Provider gebunden) oder `undefined`, wenn das Plugin keinen gültigen Dienst meldet. */
export function chatExtensions(provider: unknown): (ChatExtensions & { service: string }) | undefined {
  if (typeof provider !== "object" || provider === null) return undefined;
  const service = (provider as Record<string, unknown>)["service"];
  if (typeof service !== "string" || !SERVICE_PATTERN.test(service)) return undefined;
  const out: Record<string, unknown> = { service };
  for (const name of METHODS) {
    if (name !== "service" && hasChatMethod(provider, name)) out[name] = (provider as Record<string, (...args: unknown[]) => unknown>)[name]?.bind(provider);
  }
  return out as unknown as ChatExtensions & { service: string };
}

/** Fähigkeiten lesen; fehlt `capabilities()` oder wirft es, ist alles `false`. */
export async function readChatCapabilities(ext: ChatExtensions | undefined): Promise<ChatCapabilities> {
  if (ext === undefined || !hasChatMethod(ext, "capabilities")) return { ...NO_CHAT_CAPABILITIES };
  try {
    const v: unknown = await ext.capabilities();
    const r = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
    return { threads: r["threads"] === true, buttons: r["buttons"] === true, edit: r["edit"] === true, files: r["files"] === true };
  } catch {
    return { ...NO_CHAT_CAPABILITIES };
  }
}

// ---------------------------------------------------------------------------
// Fremdtext
// ---------------------------------------------------------------------------

/** Höchstlänge einer Nachricht, die der Server verarbeitet (Zeichen) */
export const MAX_INBOUND = 8000;
/** Höchstlänge des Titels einer Aufgabe aus dem Chat */
export const MAX_CHAT_TITLE = 120;
/** Höchstlänge einer ausgehenden Nachricht (Telegram erlaubt 4096) */
export const MAX_OUTBOUND = 3500;

/** Eingehender Text als Daten: Steuerzeichen raus, gekürzt, entschärft (`/quine`-Zeilen, Marker, `@`). */
export function inboundText(text: string, max: number = MAX_INBOUND): string {
  return sanitizeText(text, max);
}

/** Ausgehender Text: gekürzt und entschärft; eine Zeile, die mit `/quine` beginnt, wird nie als Befehl gesendet. */
export function outboundText(text: string, max: number = MAX_OUTBOUND): string {
  return sanitizeText(text, max);
}

/** Titel einer Aufgabe: erste nichtleere Zeile, einzeilig, gekürzt, entschärft */
export function titleOf(text: string): string {
  const first = text.split(/\r?\n/).find((l) => l.trim() !== "") ?? "";
  return sanitizeLine(first, MAX_CHAT_TITLE);
}

// ---------------------------------------------------------------------------
// Befehle
// ---------------------------------------------------------------------------

export type ChatCommand =
  | { kind: "new"; text: string }
  | { kind: "approve"; note: string }
  | { kind: "reject"; reason: string }
  | { kind: "answer"; text: string }
  | { kind: "bind"; code: string }
  | { kind: "none" };

const NEW_TASK = /^\s*(?:@quine\b|\/quine(?:@[A-Za-z0-9_]+)?[ \t]+neu\b)[ \t]*[:,]?[ \t]*([\s\S]*)$/i;
const PREFIX = /^\s*(?:@quine\b[ \t]*[:,]?[ \t]*|\/quine(?:@[A-Za-z0-9_]+)?[ \t]+)?/i;
const APPROVE = /^freigeben\b[ \t]*[:,.!]?[ \t]*([\s\S]*)$/i;
const REJECT = /^ablehnen\b[ \t]*[:,]?[ \t]*([\s\S]*)$/i;
const BIND = /^\s*(?:\/(?:start|bind|binden)(?:@[A-Za-z0-9_]+)?[ \t]+([A-Za-z2-9]{4}-?[A-Za-z2-9]{4})|([A-Za-z2-9]{4}-[A-Za-z2-9]{4}))\s*$/;

/** Einmalcode in der Form `ABCD-EFGH` (ohne 0, 1, I, O); Groß-/Kleinschreibung und der Strich sind beliebig */
export const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export const normalizeCode = (code: string): string => code.replace(/[\s-]/g, "").toUpperCase();

/**
 * Liest den Befehl einer Nachricht eines **Menschen** (Nachrichten von Bots und von Quine selbst werden vorher verworfen; Agent-Ausgaben
 * gelangen nie hierher). `inThread`: Die Nachricht antwortet auf eine Nachricht von Quine zu einer Aufgabe. Der Text ist noch roh.
 *  - ohne Thread: `@quine …` oder `/quine neu …` legt eine Aufgabe an; in einer Direktnachricht außerdem der Einmalcode (`direct`).
 *  - im Thread: `freigeben [Hinweis]`, `ablehnen <Grund>`, sonst eine Antwort (`1: …` oder freier Text).
 */
export function parseChatCommand(text: string, options: { inThread: boolean; direct: boolean }): ChatCommand {
  const raw = text.replace(/\r\n?/g, "\n");
  if (raw.trim() === "") return { kind: "none" };
  if (options.inThread) {
    const body = raw.replace(PREFIX, "").trim();
    const approve = APPROVE.exec(body);
    if (approve) return { kind: "approve", note: (approve[1] ?? "").trim() };
    const reject = REJECT.exec(body);
    if (reject) return { kind: "reject", reason: (reject[1] ?? "").trim() };
    return { kind: "answer", text: raw.trim() };
  }
  if (options.direct) {
    const bind = BIND.exec(raw);
    if (bind) return { kind: "bind", code: normalizeCode((bind[1] ?? bind[2]) as string) };
  }
  const created = NEW_TASK.exec(raw);
  if (created) return (created[1] ?? "").trim() === "" ? { kind: "none" } : { kind: "new", text: (created[1] as string).trim() };
  return { kind: "none" };
}
