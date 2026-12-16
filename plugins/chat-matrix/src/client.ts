/**
 * Dünner Client für die Matrix Client-Server-API (nur `fetch`, keine Abhängigkeit). Das Zugangs-Token steht nur im Header `Authorization`
 * und wird nie in einer Meldung, einem Log oder einem Fehler genannt (`scrub`). Antworten des Homeservers und alle Texte darin sind Daten:
 * Sie werden gelesen, nie ausgeführt.
 */
import { randomUUID } from "node:crypto";

export const TOKEN_SECRET = "MATRIX_ACCESS_TOKEN";
const API = "/_matrix/client/v3";

/** Fehlercodes, bei denen Wiederholen nicht hilft, bis jemand das Token oder das Konto ändert */
const FATAL_ERRCODES = new Set(["M_UNKNOWN_TOKEN", "M_MISSING_TOKEN", "M_USER_DEACTIVATED", "M_USER_LOCKED", "M_SOFT_LOGOUT"]);

/** Fehler des Homeservers oder des Netzes; die Meldung enthält nie das Token. */
export class MatrixError extends Error {
  constructor(
    message: string,
    readonly options: {
      /** HTTP-Status; fehlt bei Netzfehlern */
      status?: number;
      /** `errcode` der Antwort, z. B. `M_LIMIT_EXCEEDED` */
      errcode?: string;
      /** Millisekunden, die der Server bei Ratenbegrenzung zu warten verlangt (`retry_after_ms`) */
      retryAfterMs?: number;
    } = {},
  ) {
    super(message);
    this.name = "MatrixError";
  }

  get status(): number | undefined {
    return this.options.status;
  }

  get errcode(): string | undefined {
    return this.options.errcode;
  }

  get retryAfterMs(): number | undefined {
    return this.options.retryAfterMs;
  }

  /** Das Token ist ungültig oder das Konto gesperrt (401, `M_UNKNOWN_TOKEN` …): Wiederholen hilft nicht. Ein 403 allein (z. B. kein Zutritt zu einem Raum) ist es nicht. */
  get fatal(): boolean {
    return this.options.status === 401 || (this.options.errcode !== undefined && FATAL_ERRCODES.has(this.options.errcode));
  }
}

/** Ersetzt das Token (auch in der URL-Form) in einem Text durch `***`. */
export function scrub(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  return text.split(token).join("***").split(encodeURIComponent(token)).join("***");
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 200);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;

/** Ereignis in der Zeitleiste eines Raums (nur, was das Plugin liest) */
export interface MatrixEvent {
  event_id: string;
  type: string;
  sender: string;
  origin_server_ts?: number;
  content?: Record<string, unknown>;
}

export interface JoinedRoom {
  timeline?: { events?: MatrixEvent[]; limited?: boolean };
  summary?: { "m.joined_member_count"?: number };
}

export interface SyncResponse {
  next_batch: string;
  rooms?: { join?: Record<string, JoinedRoom> };
  account_data?: { events?: { type: string; content?: Record<string, unknown> }[] };
}

export interface MatrixClientDeps {
  /** Liest das Token bei jedem Aufruf (nie beim Laden) */
  secrets: (name: string) => Promise<string | undefined>;
  /** Basis-Adresse des Homeservers; leer: nicht eingerichtet */
  homeserverUrl: string;
  fetch?: typeof fetch;
  /** Erzeugt Transaktionskennungen für das Senden (Tests ersetzen es) */
  txnId?: () => string;
}

/** Filter für /sync: nur Textnachrichten, keine Anwesenheit, keine flüchtigen Ereignisse; `m.direct` für die Erkennung von Direktchats. */
export const SYNC_FILTER = {
  presence: { types: [] },
  account_data: { types: ["m.direct"] },
  room: {
    ephemeral: { types: [] },
    account_data: { types: [] },
    state: { types: [], lazy_load_members: true },
    timeline: { types: ["m.room.message"], limit: 50 },
  },
};

export class MatrixClient {
  private readonly doFetch: typeof fetch;
  private readonly base: string;
  private readonly txn: () => string;

  constructor(private readonly deps: MatrixClientDeps) {
    this.doFetch = deps.fetch ?? ((input, init) => fetch(input, init));
    this.base = deps.homeserverUrl.replace(/\/+$/, "");
    this.txn = deps.txnId ?? (() => `quine-${randomUUID()}`);
  }

  /** Ist ein Homeserver eingetragen? */
  get configured(): boolean {
    return this.base !== "";
  }

  /** Ruft einen Endpunkt auf. Wirft `MatrixError` ohne Token im Text. `signal` bricht die Anfrage ab; `timeoutMs` ist die Frist insgesamt. */
  async call<T>(method: "GET" | "PUT", path: string, options: { query?: Record<string, string>; body?: unknown; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<T> {
    if (this.base === "") throw new MatrixError("Matrix: homeserverUrl ist nicht gesetzt (plugins.json)", { status: 401 });
    const token = await this.deps.secrets(TOKEN_SECRET);
    if (token === undefined || token === "") throw new MatrixError(`Das Secret ${TOKEN_SECRET} ist nicht gesetzt`, { status: 401 });
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 60_000);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const query = options.query === undefined ? "" : `?${Object.entries(options.query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
    const label = `${method} ${path.replace(/\/(send|rooms)\/.*$/, "/$1/…")}`;
    let response: Response;
    try {
      response = await this.doFetch(`${this.base}${API}${path}${query}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new MatrixError(`Matrix: ${label} nicht möglich, der Homeserver ist nicht erreichbar (${scrub(firstLine(reason), token)})`);
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new MatrixError(`Matrix: ${label} lieferte keine gültige Antwort (HTTP ${response.status})`, { status: response.status });
    }
    if (!response.ok) {
      const errcode = isRecord(body) && typeof body["errcode"] === "string" ? body["errcode"].slice(0, 60) : undefined;
      const description = isRecord(body) && typeof body["error"] === "string" ? scrub(firstLine(body["error"]), token) : "";
      const retryRaw = isRecord(body) ? body["retry_after_ms"] : undefined;
      const retry = typeof retryRaw === "number" && Number.isFinite(retryRaw) ? Math.max(0, Math.ceil(retryRaw)) : undefined;
      const hint = response.status === 401 ? " – das Token ist ungültig (MATRIX_ACCESS_TOKEN)" : errcode === "M_LIMIT_EXCEEDED" ? " – Ratenbegrenzung, Quine wartet" : "";
      throw new MatrixError(`Matrix: ${label} fehlgeschlagen (HTTP ${response.status}${errcode === undefined ? "" : ` ${scrub(errcode, token)}`})${description === "" ? "" : `: ${description}`}${hint}`, {
        status: response.status,
        ...(errcode === undefined ? {} : { errcode }),
        ...(retry === undefined ? {} : { retryAfterMs: retry }),
      });
    }
    if (!isRecord(body)) throw new MatrixError(`Matrix: ${label} lieferte keine gültige Antwort (HTTP ${response.status})`, { status: response.status });
    return body as T;
  }

  /** Das eigene Konto (`user_id`) */
  async whoami(signal?: AbortSignal): Promise<{ user_id: string }> {
    const r = await this.call<{ user_id?: unknown }>("GET", "/account/whoami", { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
    if (typeof r.user_id !== "string" || r.user_id === "") throw new MatrixError("Matrix: whoami lieferte keine Benutzer-ID");
    return { user_id: r.user_id };
  }

  /** Anzeigename eines Benutzers; `undefined`, wenn es keinen gibt oder die Abfrage scheitert (nur ein Hilfsmittel für Erwähnungen). */
  async displayName(userId: string, signal?: AbortSignal): Promise<string | undefined> {
    try {
      const r = await this.call<{ displayname?: unknown }>("GET", `/profile/${encodeURIComponent(userId)}`, { ...(signal ? { signal } : {}), timeoutMs: 15_000 });
      return typeof r.displayname === "string" && r.displayname !== "" ? r.displayname.slice(0, 100) : undefined;
    } catch (error) {
      if (signal?.aborted) throw error;
      return undefined;
    }
  }

  /** Long polling: `since` ist der `next_batch` der letzten verarbeiteten Antwort (leer: erste Synchronisation, ohne Wartezeit). */
  sync(input: { since?: string; timeoutSeconds: number }, signal?: AbortSignal): Promise<SyncResponse> {
    const first = input.since === undefined;
    return this.call<SyncResponse>("GET", "/sync", {
      query: { filter: JSON.stringify(SYNC_FILTER), timeout: first ? "0" : String(input.timeoutSeconds * 1000), ...(first ? {} : { since: input.since as string }) },
      ...(signal ? { signal } : {}),
      timeoutMs: (first ? 0 : input.timeoutSeconds * 1000) + 30_000,
    });
  }

  /**
   * Sendet reinen Text (`m.text` ohne `formatted_body`: nichts im Text wird als Formatierung gelesen), optional als Antwort auf ein Ereignis.
   * Liefert die Kennung des gesendeten Ereignisses.
   */
  async sendMessage(input: { roomId: string; text: string; replyTo?: string }): Promise<{ event_id: string }> {
    const content = {
      msgtype: "m.text",
      body: input.text.slice(0, 16_000),
      ...(input.replyTo === undefined ? {} : { "m.relates_to": { "m.in_reply_to": { event_id: input.replyTo } } }),
    };
    const r = await this.call<{ event_id?: unknown }>("PUT", `/rooms/${encodeURIComponent(input.roomId)}/send/m.room.message/${encodeURIComponent(this.txn())}`, { body: content, timeoutMs: 30_000 });
    if (typeof r.event_id !== "string" || r.event_id === "") throw new MatrixError("Matrix: Senden lieferte keine Ereignis-Kennung");
    return { event_id: r.event_id };
  }
}
