/**
 * Dünner Client für die Slack Web API (nur `fetch`, keine Abhängigkeit). Die Tokens (Bot-Token `xoxb-…`, App-Token `xapp-…`) stehen nur im
 * Header der Anfrage und werden nie in einer Meldung, einem Log oder einem Fehler genannt (`scrub`). Antworten der API und alle Texte darin
 * sind Daten: Sie werden gelesen, nie ausgeführt.
 */

export const BOT_TOKEN_SECRET = "SLACK_BOT_TOKEN";
export const APP_TOKEN_SECRET = "SLACK_APP_TOKEN";
export const API_BASE = "https://slack.com/api";

/** Fehler der Slack-API oder des Netzes; die Meldung enthält nie ein Token. */
export class SlackError extends Error {
  constructor(
    message: string,
    readonly options: {
      /** HTTP-Status; fehlt bei Netzfehlern */
      status?: number;
      /** Fehlercode der API (`error` in der Antwort), z. B. `invalid_auth` */
      code?: string;
      /** Sekunden, die Slack bei Ratenbegrenzung (429, `Retry-After`) zu warten verlangt */
      retryAfter?: number;
    } = {},
  ) {
    super(message);
    this.name = "SlackError";
  }

  get status(): number | undefined {
    return this.options.status;
  }

  get code(): string | undefined {
    return this.options.code;
  }

  get retryAfter(): number | undefined {
    return this.options.retryAfter;
  }

  /** Ein Token fehlt oder ist ungültig: Wiederholen hilft nicht, bis jemand es ändert. */
  get fatal(): boolean {
    return ["invalid_auth", "not_authed", "account_inactive", "token_revoked", "token_expired", "missing_scope", "invalid_token"].includes(this.options.code ?? "");
  }
}

/** Ersetzt die Tokens (auch URL-kodiert) in einem Text durch `***`. */
export function scrub(text: string, tokens: readonly (string | undefined)[]): string {
  let out = text;
  for (const token of tokens) {
    if (token === undefined || token === "") continue;
    out = out.split(token).join("***").split(encodeURIComponent(token)).join("***");
  }
  return out;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 200);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Slack-Text kodiert `&`, `<` und `>`; ausgehender Text wird so entschärft, dass nichts als Erwähnung, Link oder Befehl gilt. */
export const escapeText = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface SlackMessage {
  ts: string;
  thread_ts?: string;
  channel?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  text?: string;
  username?: string;
  /** Block Kit der Nachricht (nur ob Buttons dabei sind, wird gelesen) */
  blocks?: unknown[];
}

export interface SlackButton {
  /** `qn:approve` oder `qn:reject` */
  action_id: string;
  text: string;
}

export interface SlackClientDeps {
  /** Liest ein Token bei jedem Aufruf (nie beim Laden) */
  secrets: (name: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
  apiBase?: string;
}

export class SlackClient {
  private readonly doFetch: typeof fetch;
  private readonly base: string;

  constructor(private readonly deps: SlackClientDeps) {
    this.doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
    this.base = deps.apiBase ?? API_BASE;
  }

  /** Beide Tokens (soweit gesetzt), nur für `scrub` */
  async tokens(): Promise<(string | undefined)[]> {
    return [await this.deps.secrets(BOT_TOKEN_SECRET), await this.deps.secrets(APP_TOKEN_SECRET)];
  }

  /** Meldung ohne Tokens, auch für Texte, die nicht aus einem API-Aufruf stammen (z. B. der WebSocket) */
  async clean(text: string): Promise<string> {
    return scrub(firstLine(text), await this.tokens());
  }

  /**
   * Ruft eine Methode der Web API auf. `auth` wählt das Token (`bot` oder `app`); `json` schickt einen JSON-Rumpf (für Blocks), sonst
   * ein Formular. Wirft `SlackError` ohne Token im Text.
   */
  async call<T extends Record<string, unknown>>(method: string, params: Record<string, unknown>, options: { auth: "bot" | "app"; json?: boolean; signal?: AbortSignal; timeoutMs?: number }): Promise<T> {
    const secret = options.auth === "bot" ? BOT_TOKEN_SECRET : APP_TOKEN_SECRET;
    const token = await this.deps.secrets(secret);
    if (token === undefined || token === "") throw new SlackError(`Das Secret ${secret} ist nicht gesetzt`, { code: "not_authed" });
    const all = [token, ...(await this.tokens())];
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    let body: string;
    if (options.json === true) {
      headers["content-type"] = "application/json; charset=utf-8";
      body = JSON.stringify(params);
    } else {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
    }
    let response: Response;
    try {
      response = await this.doFetch(`${this.base}/${method}`, { method: "POST", headers, body, signal });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new SlackError(`Slack: ${method} nicht möglich, die API ist nicht erreichbar (${scrub(firstLine(reason), all)})`);
    }
    if (response.status === 429) {
      const header = Number(response.headers.get("retry-after"));
      const retry = Number.isFinite(header) ? Math.max(1, Math.ceil(header)) : 1;
      throw new SlackError(`Slack: ${method} fehlgeschlagen (HTTP 429) – Ratenbegrenzung, Quine wartet`, { status: 429, code: "ratelimited", retryAfter: retry });
    }
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      throw new SlackError(`Slack: ${method} lieferte keine gültige Antwort (HTTP ${response.status})`, { status: response.status });
    }
    if (!isRecord(parsed) || parsed["ok"] !== true) {
      const code = isRecord(parsed) && typeof parsed["error"] === "string" ? scrub(firstLine(parsed["error"]), all) : "";
      const hint = code === "invalid_auth" || code === "not_authed" ? ` – das Token ist ungültig (${secret})` : "";
      throw new SlackError(`Slack: ${method} fehlgeschlagen (HTTP ${response.status})${code === "" ? "" : `: ${code}`}${hint}`, { status: response.status, ...(code === "" ? {} : { code }) });
    }
    return parsed as T;
  }

  /** Adresse für Socket Mode (App-Token); gilt kurz und nur einmal */
  async openConnection(signal?: AbortSignal): Promise<string> {
    const r = await this.call<{ url?: unknown }>("apps.connections.open", {}, { auth: "app", ...(signal ? { signal } : {}), timeoutMs: 15_000 });
    if (typeof r.url !== "string" || !r.url.startsWith("wss://")) throw new SlackError("Slack: apps.connections.open lieferte keine Adresse");
    return r.url;
  }

  /** Kennung des Bots (`user_id`, `bot_id`) */
  async authTest(signal?: AbortSignal): Promise<{ userId: string; botId?: string }> {
    const r = await this.call<{ user_id?: unknown; bot_id?: unknown }>("auth.test", {}, { auth: "bot", ...(signal ? { signal } : {}), timeoutMs: 15_000 });
    if (typeof r.user_id !== "string") throw new SlackError("Slack: auth.test lieferte keine Bot-Kennung");
    return { userId: r.user_id, ...(typeof r.bot_id === "string" ? { botId: r.bot_id } : {}) };
  }

  /** Sendet Text (`mrkdwn: false`, `<`, `>`, `&` entschärft), optional im Thread und mit Buttons unter dem Text. */
  async postMessage(input: { channel: string; text: string; threadTs?: string; buttons?: readonly SlackButton[] }): Promise<{ channel: string; ts: string }> {
    const text = input.text.slice(0, 3000);
    const buttons = input.buttons ?? [];
    const blocks =
      buttons.length === 0
        ? undefined
        : [
            { type: "section", text: { type: "plain_text", text: text === "" ? " " : text, emoji: false } },
            {
              type: "actions",
              elements: buttons.map((b) => ({ type: "button", action_id: b.action_id, text: { type: "plain_text", text: b.text.slice(0, 75), emoji: false }, value: b.action_id })),
            },
          ];
    const r = await this.call<{ channel?: unknown; ts?: unknown }>(
      "chat.postMessage",
      { channel: input.channel, text: escapeText(text), mrkdwn: false, unfurl_links: false, unfurl_media: false, link_names: false, ...(input.threadTs === undefined ? {} : { thread_ts: input.threadTs }), ...(blocks === undefined ? {} : { blocks }) },
      { auth: "bot", json: true },
    );
    if (typeof r.ts !== "string") throw new SlackError("Slack: chat.postMessage lieferte keine Nachrichtenkennung");
    return { channel: typeof r.channel === "string" ? r.channel : input.channel, ts: r.ts };
  }

  /** Nachrichten eines Threads (einschließlich der Wurzel), ab `oldest` (Sekunden mit Nachkommastellen, ausschließlich) */
  async replies(input: { channel: string; ts: string; oldest?: string }): Promise<SlackMessage[]> {
    const r = await this.call<{ messages?: unknown }>("conversations.replies", { channel: input.channel, ts: input.ts, limit: 200, ...(input.oldest === undefined ? {} : { oldest: input.oldest }) }, { auth: "bot" });
    return Array.isArray(r.messages) ? (r.messages.filter((m) => isRecord(m) && typeof m["ts"] === "string") as unknown as SlackMessage[]) : [];
  }
}
