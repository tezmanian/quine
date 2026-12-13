/**
 * Dünner Client für die Telegram Bot API (nur `fetch`, keine Abhängigkeit). Das Token steht nur im Pfad der Anfrage und wird nie in einer
 * Meldung, einem Log oder einem Fehler genannt (`scrub`). Antworten der API und alle Texte darin sind Daten: Sie werden gelesen, nie ausgeführt.
 */

export const TOKEN_SECRET = "TELEGRAM_BOT_TOKEN";
export const API_BASE = "https://api.telegram.org";

/** Fehler der Telegram-API oder des Netzes; die Meldung enthält nie das Token. */
export class TelegramError extends Error {
  constructor(
    message: string,
    readonly options: {
      /** HTTP-Status oder `error_code` der API; fehlt bei Netzfehlern */
      status?: number;
      /** Sekunden, die Telegram bei Ratenbegrenzung (429) zu warten verlangt */
      retryAfter?: number;
    } = {},
  ) {
    super(message);
    this.name = "TelegramError";
  }

  get status(): number | undefined {
    return this.options.status;
  }

  get retryAfter(): number | undefined {
    return this.options.retryAfter;
  }

  /** Das Token ist ungültig oder der Bot gesperrt: Wiederholen hilft nicht, bis jemand es ändert. */
  get fatal(): boolean {
    return this.options.status === 401 || this.options.status === 403 || this.options.status === 404;
  }
}

/** Ersetzt das Token (auch in der URL-Form) in einem Text durch `***`. */
export function scrub(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  return text.split(token).join("***").split(encodeURIComponent(token)).join("***");
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 200);

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel" | string;
}

export interface TelegramMessage {
  message_id: number;
  date?: number;
  chat: TelegramChat;
  from?: TelegramUser;
  sender_chat?: TelegramChat;
  text?: string;
  reply_to_message?: { message_id: number };
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface InlineButton {
  text: string;
  callback_data: string;
}

export interface TelegramClientDeps {
  /** Liest das Token bei jedem Aufruf (nie beim Laden) */
  secrets: (name: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
  apiBase?: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export class TelegramClient {
  private readonly doFetch: typeof fetch;
  private readonly base: string;

  constructor(private readonly deps: TelegramClientDeps) {
    this.doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
    this.base = deps.apiBase ?? API_BASE;
  }

  /**
   * Ruft eine Methode der Bot API auf (POST, JSON). Wirft `TelegramError` ohne Token im Text. `signal` bricht die Anfrage ab
   * (Beenden des Pollings); `timeoutMs` ist die Frist der Anfrage insgesamt.
   */
  async call<T>(method: string, params: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    const token = await this.deps.secrets(TOKEN_SECRET);
    if (token === undefined || token === "") throw new TelegramError(`Das Secret ${TOKEN_SECRET} ist nicht gesetzt`, { status: 401 });
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    let response: Response;
    try {
      response = await this.doFetch(`${this.base}/bot${token}/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(params), signal });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new TelegramError(`Telegram: ${method} nicht möglich, die API ist nicht erreichbar (${scrub(firstLine(reason), token)})`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new TelegramError(`Telegram: ${method} lieferte keine gültige Antwort (HTTP ${response.status})`, { status: response.status });
    }
    if (!isRecord(body) || body["ok"] !== true) {
      const description = isRecord(body) && typeof body["description"] === "string" ? scrub(firstLine(body["description"]), token) : "";
      const parameters = isRecord(body) && isRecord(body["parameters"]) ? body["parameters"] : {};
      const retry = typeof parameters["retry_after"] === "number" && Number.isFinite(parameters["retry_after"]) ? Math.max(0, Math.ceil(parameters["retry_after"])) : undefined;
      const code = isRecord(body) && typeof body["error_code"] === "number" ? body["error_code"] : response.status;
      const hint = code === 401 ? " – das Token ist ungültig (TELEGRAM_BOT_TOKEN)" : code === 429 ? " – Ratenbegrenzung, Quine wartet" : "";
      throw new TelegramError(`Telegram: ${method} fehlgeschlagen (HTTP ${code})${description === "" ? "" : `: ${description}`}${hint}`, { status: code, ...(retry === undefined ? {} : { retryAfter: retry }) });
    }
    return body["result"] as T;
  }

  getMe(signal?: AbortSignal): Promise<TelegramUser> {
    return this.call<TelegramUser>("getMe", {}, { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
  }

  /** Long polling: `offset` ist die Kennung des nächsten gewünschten Updates (bestätigt alle davor). */
  getUpdates(input: { offset?: number; timeoutSeconds: number; allowedUpdates?: readonly string[] }, signal?: AbortSignal): Promise<TelegramUpdate[]> {
    return this.call<TelegramUpdate[]>(
      "getUpdates",
      { timeout: input.timeoutSeconds, allowed_updates: input.allowedUpdates ?? ["message", "callback_query"], ...(input.offset === undefined ? {} : { offset: input.offset }) },
      { ...(signal ? { signal } : {}), timeoutMs: (input.timeoutSeconds + 15) * 1000 },
    );
  }

  /** Sendet reinen Text (kein `parse_mode`: nichts im Text wird als Formatierung gelesen), optional als Antwort und mit Inline-Buttons. */
  sendMessage(input: { chatId: string; text: string; replyTo?: number; buttons?: readonly InlineButton[] }): Promise<TelegramMessage> {
    return this.call<TelegramMessage>("sendMessage", {
      chat_id: input.chatId,
      text: input.text.slice(0, 4096),
      disable_web_page_preview: true,
      ...(input.replyTo === undefined ? {} : { reply_to_message_id: input.replyTo, allow_sending_without_reply: true }),
      ...(input.buttons === undefined || input.buttons.length === 0 ? {} : { reply_markup: { inline_keyboard: [input.buttons.map((b) => ({ text: b.text, callback_data: b.callback_data }))] } }),
    });
  }

  async answerCallbackQuery(id: string, text?: string): Promise<void> {
    await this.call<boolean>("answerCallbackQuery", { callback_query_id: id, ...(text === undefined ? {} : { text: text.slice(0, 200) }) }, { timeoutMs: 15_000 });
  }
}
