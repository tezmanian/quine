/**
 * Dünner Client für die Discord REST-API v10 (nur `fetch`, keine Abhängigkeit). Das Token steht nur im Header `Authorization` und wird nie
 * in einer Meldung, einem Log oder einem Fehler genannt (`scrub`). Antworten der API und alle Texte darin sind Daten: Sie werden gelesen,
 * nie ausgeführt. Ids (Snowflakes) sind lange Zahlen und bleiben Zeichenketten.
 */

export const TOKEN_SECRET = "DISCORD_BOT_TOKEN";
export const API_BASE = "https://discord.com/api/v10";
/** Längste Nachricht, die Discord annimmt */
export const MAX_CONTENT = 2000;
export const CUSTOM_ID_PREFIX = "qn:";
export const BUTTON_IDS = ["approve", "reject"] as const;
export type ButtonId = (typeof BUTTON_IDS)[number];

/** Fehler der Discord-API oder des Netzes; die Meldung enthält nie das Token. */
export class DiscordError extends Error {
  constructor(
    message: string,
    readonly options: {
      /** HTTP-Status; fehlt bei Netzfehlern */
      status?: number;
      /** Sekunden, die Discord bei Ratenbegrenzung (429) zu warten verlangt */
      retryAfter?: number;
    } = {},
  ) {
    super(message);
    this.name = "DiscordError";
  }

  get status(): number | undefined {
    return this.options.status;
  }

  get retryAfter(): number | undefined {
    return this.options.retryAfter;
  }

  /** Das Token ist ungültig oder der Bot gesperrt: Wiederholen hilft nicht, bis jemand es ändert. */
  get fatal(): boolean {
    return this.options.status === 401 || this.options.status === 403;
  }
}

/** Ersetzt das Token (auch URL-kodiert) und weitere geheime Werte in einem Text durch `***`. */
export function scrub(text: string, ...secrets: (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret === undefined || secret === "") continue;
    out = out.split(secret).join("***").split(encodeURIComponent(secret)).join("***");
  }
  return out;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 200);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

export interface DiscordUser {
  id: string;
  username?: string;
  global_name?: string | null;
  bot?: boolean;
}

export interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author?: DiscordUser;
  /** gesetzt bei Nachrichten von Webhooks */
  webhook_id?: string;
  content?: string;
  timestamp?: string;
  message_reference?: { message_id?: string; channel_id?: string; guild_id?: string };
  mentions?: DiscordUser[];
}

export interface DiscordInteraction {
  id: string;
  token: string;
  /** 3 = Message Component */
  type: number;
  channel_id?: string;
  guild_id?: string;
  member?: { user?: DiscordUser };
  user?: DiscordUser;
  message?: DiscordMessage;
  data?: { custom_id?: string; component_type?: number };
}

export interface ButtonSpec {
  id: ButtonId;
  label: string;
}

export interface DiscordClientDeps {
  /** Liest das Token bei jedem Aufruf (nie beim Laden) */
  secrets: (name: string) => Promise<string | undefined>;
  fetch?: typeof fetch;
  apiBase?: string;
}

/** Baut die Button-Komponenten: nur `approve`/`reject`, mit festen `custom_id`-Werten (Freigeben grün, Ablehnen rot). */
export function buttonComponents(buttons: readonly { id: string; label: string }[] | undefined): Record<string, unknown>[] {
  const rows = (buttons ?? []).filter((b): b is ButtonSpec => (BUTTON_IDS as readonly string[]).includes(b.id));
  if (rows.length === 0) return [];
  return [{ type: 1, components: rows.map((b) => ({ type: 2, style: b.id === "approve" ? 3 : 4, label: b.label.slice(0, 80) || b.id, custom_id: `${CUSTOM_ID_PREFIX}${b.id}` })) }];
}

export class DiscordClient {
  private readonly doFetch: typeof fetch;
  private readonly base: string;

  constructor(private readonly deps: DiscordClientDeps) {
    this.doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
    this.base = deps.apiBase ?? API_BASE;
  }

  /** Das Token für das Gateway (Identify); gleiche Regeln wie bei den REST-Aufrufen. */
  async token(): Promise<string> {
    const token = await this.deps.secrets(TOKEN_SECRET);
    if (token === undefined || token === "") throw new DiscordError(`Das Secret ${TOKEN_SECRET} ist nicht gesetzt`, { status: 401 });
    return token;
  }

  /**
   * Ruft die REST-API auf. Wirft `DiscordError` ohne Token im Text. `auth: false` für den Rückruf einer Interaktion (dort gilt das
   * Token der Interaktion im Pfad, nicht das des Bots).
   */
  async call<T>(method: "GET" | "POST", path: string, body: Record<string, unknown> | undefined, options: { signal?: AbortSignal; timeoutMs?: number; auth?: boolean; extraSecret?: string } = {}): Promise<T> {
    const auth = options.auth !== false;
    const token = auth ? await this.token() : undefined;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 30_000);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const clean = (text: string): string => scrub(text, token, options.extraSecret);
    const label = `${method} ${clean(path.split("?", 1)[0] ?? "")}`;
    let response: Response;
    try {
      response = await this.doFetch(`${this.base}${path}`, {
        method,
        headers: { ...(token === undefined ? {} : { authorization: `Bot ${token}` }), "user-agent": "Quine (chat-discord, 0.1)", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new DiscordError(`Discord: ${label} nicht möglich, die API ist nicht erreichbar (${clean(firstLine(reason))})`);
    }
    if (response.status === 204) return undefined as T;
    let parsed: unknown;
    try {
      parsed = await response.json();
    } catch {
      if (response.ok) return undefined as T; // z. B. leere Antwort auf den Rückruf einer Interaktion
      throw new DiscordError(`Discord: ${label} lieferte keine gültige Antwort (HTTP ${response.status})`, { status: response.status });
    }
    if (!response.ok) {
      const description = isRecord(parsed) && typeof parsed["message"] === "string" ? clean(firstLine(parsed["message"])) : "";
      const header = Number(response.headers.get("retry-after"));
      const fromBody = isRecord(parsed) && typeof parsed["retry_after"] === "number" ? parsed["retry_after"] : Number.NaN;
      const raw = Number.isFinite(header) && response.headers.has("retry-after") ? header : fromBody;
      const retry = Number.isFinite(raw) ? Math.max(0, Math.ceil(raw)) : undefined;
      const hint = response.status === 401 ? " – das Token ist ungültig (DISCORD_BOT_TOKEN)" : response.status === 429 ? " – Ratenbegrenzung, Quine wartet" : "";
      throw new DiscordError(`Discord: ${label} fehlgeschlagen (HTTP ${response.status})${description === "" ? "" : `: ${description}`}${hint}`, {
        status: response.status,
        ...(response.status === 429 ? { retryAfter: retry ?? 1 } : {}),
      });
    }
    return parsed as T;
  }

  /** Identität des Bots */
  getMe(signal?: AbortSignal): Promise<DiscordUser> {
    return this.call<DiscordUser>("GET", "/users/@me", undefined, { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
  }

  /** Adresse des Gateways */
  async getGatewayUrl(signal?: AbortSignal): Promise<string> {
    const r = await this.call<{ url?: unknown }>("GET", "/gateway/bot", undefined, { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
    if (typeof r?.url !== "string") throw new DiscordError("Discord: GET /gateway/bot lieferte keine Adresse");
    return r.url;
  }

  /**
   * Sendet reinen Text (`allowed_mentions` leer: nichts im Text pingt jemanden), optional als Antwort auf eine Nachricht und mit Buttons.
   * Längere Texte werden auf 2000 Zeichen gekürzt.
   */
  sendMessage(input: { channelId: string; text: string; replyTo?: string; buttons?: readonly { id: string; label: string }[] }): Promise<DiscordMessage> {
    const components = buttonComponents(input.buttons);
    return this.call<DiscordMessage>("POST", `/channels/${encodeURIComponent(input.channelId)}/messages`, {
      content: input.text.slice(0, MAX_CONTENT),
      allowed_mentions: { parse: [] },
      ...(input.replyTo === undefined ? {} : { message_reference: { message_id: input.replyTo, channel_id: input.channelId, fail_if_not_exists: false } }),
      ...(components.length === 0 ? {} : { components }),
    });
  }

  /** Beantwortet eine Interaktion mit „Deferred Update“ (Typ 6): der Button bleibt unverändert, zeigt aber keinen Fehler. */
  async acknowledgeInteraction(interaction: { id: string; token: string }): Promise<void> {
    await this.call<undefined>("POST", `/interactions/${encodeURIComponent(interaction.id)}/${encodeURIComponent(interaction.token)}/callback`, { type: 6 }, { auth: false, timeoutMs: 10_000, extraSecret: interaction.token });
  }
}
