import { readFileSync } from "node:fs";
import { request as httpsRequest, Agent as HttpsAgent } from "node:https";
import { rootCertificates } from "node:tls";
import { Readable } from "node:stream";

/**
 * Schlanker REST-Client für GitLab (REST-API v4, GitLab.com und selbst betriebene Instanzen). Angepasste Kopie des Clients aus
 * `plugins/scm-gitlab` (Plugins importieren sich nicht gegenseitig; weitere Kopien in `scm-gitea` und `tracker-gitea-issues`); Fehlerkorrekturen am gemeinsamen Teil gehören in alle Kopien.
 * Unterschiede zu Gitea: Header `PRIVATE-TOKEN`, API-Basis `/api/v4`, Paginierung mit `per_page` und `x-next-page`/`Link`.
 *
 * Sicherheit: Das Token wird erst beim Aufruf gelesen, geht nur an den Host aus `baseUrl` (Weiterleitungen werden nie verfolgt),
 * kommt in keine Meldung (`scrub`) und nie in eine URL.
 */

export const REQUEST_TIMEOUT_MS = 30_000;
/** Größte JSON-Antwort, die der Client liest. */
const MAX_JSON_BYTES = 16 * 1024 * 1024;
/** Mehr als so viele Bytes liest ein Log nie aus einer Antwort. */
const MAX_LOG_READ_BYTES = 64 * 1024 * 1024;
/** Seitengröße; GitLab erlaubt bis zu 100 je Seite. */
export const PAGE_SIZE = 100;
/** Sicherung gegen Endlosschleifen bei der Paginierung. */
const MAX_PAGES = 200;

export type MakeError = (message: string, status?: number) => Error;

/** Ersetzt das Token (und seine Base64-Formen) in einem Text durch `***`. */
export function scrub(text: string, token: string | undefined): string {
  if (token === undefined || token === "") return text;
  const withUser = Buffer.from(`oauth2:${token}`).toString("base64");
  const plain = Buffer.from(token).toString("base64");
  return text.split(token).join("***").split(withUser).join("***").split(plain).join("***");
}

export function firstLine(text: string): string {
  return (text.split(/\r?\n/, 1)[0] ?? "").trim().slice(0, 300);
}

/**
 * Prüft `baseUrl` (https; http nur für localhost, z. B. ein Test-Container) und liefert sie ohne abschließenden Schrägstrich,
 * Zugangsdaten, Anfrage und Anker. Ein Pfad ist erlaubt (GitLab unter `https://host/gitlab`).
 */
export function parseBaseUrl(value: unknown, makeError: MakeError): URL {
  if (typeof value !== "string" || value.trim() === "") {
    throw makeError("GitLab: Die Konfiguration baseUrl fehlt (z. B. https://gitlab.example.org); das Plugin ist nicht eingerichtet");
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw makeError("GitLab: baseUrl ist keine gültige URL (erwartet: https://gitlab.example.org)");
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
    throw makeError("GitLab: baseUrl muss mit https:// beginnen (http nur für localhost)");
  }
  if (url.username !== "" || url.password !== "") throw makeError("GitLab: baseUrl darf keine Zugangsdaten enthalten");
  if (url.search !== "" || url.hash !== "") throw makeError("GitLab: baseUrl darf keine Anfrage und keinen Anker enthalten");
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

/** `https://host[:port][/pfad]` ohne abschließenden Schrägstrich. */
export function baseOf(url: URL): string {
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

/**
 * `fetch` mit eigenem CA-Zertifikat (Node-Bordmittel: `node:https` mit `ca`, kein Fremdpaket). Die Systemzertifikate bleiben gültig;
 * die Prüfung ist nie abgeschaltet. Die Datei wird erst beim ersten Aufruf gelesen. Weiterleitungen werden nicht verfolgt.
 */
export function caFetch(caFile: string, makeError: MakeError): typeof fetch {
  let agent: HttpsAgent | undefined;
  const getAgent = (): HttpsAgent => {
    if (agent) return agent;
    let pem: string;
    try {
      pem = readFileSync(caFile, "utf8");
    } catch {
      throw makeError(`GitLab: caFile ${caFile} ist nicht lesbar`);
    }
    if (!pem.includes("BEGIN CERTIFICATE")) throw makeError(`GitLab: caFile ${caFile} enthält kein PEM-Zertifikat`);
    agent = new HttpsAgent({ ca: [...rootCertificates, pem], keepAlive: false });
    return agent;
  };
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.protocol !== "https:") return Promise.reject(makeError("GitLab: caFile gilt nur für https"));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    return new Promise<Response>((resolve, reject) => {
      let a: HttpsAgent;
      try {
        a = getAgent();
      } catch (error) {
        reject(error);
        return;
      }
      const req = httpsRequest(url, { method: init?.method ?? "GET", headers, agent: a, ...(init?.signal ? { signal: init.signal } : {}) }, (res) => {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (Array.isArray(v)) for (const x of v) out.append(k, x);
          else if (v !== undefined) out.set(k, v);
        }
        const status = res.statusCode ?? 0;
        const empty = status === 204 || status === 205 || status === 304;
        resolve(new Response(empty ? null : (Readable.toWeb(res) as ReadableStream<Uint8Array>), { status, headers: out }));
      });
      req.on("error", reject);
      if (typeof init?.body === "string") req.write(init.body);
      req.end();
    });
  }) as typeof fetch;
}

/** Fehler einer HTTP-Antwort, intern; `call` macht daraus die Fehlerklasse des Plugins. */
class HttpFailure extends Error {
  constructor(
    readonly status: number,
    readonly apiMessage: string,
  ) {
    super(apiMessage);
  }
}

export interface ClientDeps {
  secrets: (name: string) => Promise<string | undefined>;
  tokenSecret: string;
  baseUrl: unknown;
  caFile?: string | undefined;
  /** Nur für Tests: andere `fetch`-Funktion */
  fetch?: typeof fetch | undefined;
  makeError: MakeError;
  /** Welche Rechte das Token für dieses Plugin braucht (Text für Meldungen bei 403) */
  rightsHint: string;
}

export interface RequestOptions {
  query?: Record<string, string | number | undefined>;
  body?: unknown;
  signal?: AbortSignal;
}

export interface ApiResponse<T = unknown> {
  status: number;
  data: T;
  headers: Headers;
}

/** Liest höchstens `max` Bytes; mit `tail` bleibt das Ende, sonst bricht es bei Überschreitung ab. */
async function readBody(response: Response, max: number, tail: boolean): Promise<{ bytes: Buffer; cut: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) return { bytes: Buffer.alloc(0), cut: false };
  let chunks: Buffer[] = [];
  let size = 0;
  let total = 0;
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      chunks.push(Buffer.from(value));
      size += value.length;
      if (tail && size > max * 2) {
        const all = Buffer.concat(chunks);
        chunks = [all.subarray(all.length - max)];
        size = max;
        cut = true;
      }
      if (!tail && total > max) {
        await reader.cancel();
        throw new HttpFailure(0, "Antwort zu groß");
      }
      if (tail && total > MAX_LOG_READ_BYTES) {
        await reader.cancel();
        cut = true;
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const all = Buffer.concat(chunks);
  if (all.length > max) cut = true;
  return { bytes: tail ? all.subarray(Math.max(0, all.length - max)) : all, cut };
}

export class GitLabClient {
  private base: URL | undefined;
  private fetchFn: typeof fetch | undefined;

  constructor(private readonly deps: ClientDeps) {}

  /** `baseUrl` geprüft; wirft, wenn sie fehlt oder ungültig ist. */
  get baseUrl(): URL {
    this.base ??= parseBaseUrl(this.deps.baseUrl, this.deps.makeError);
    return this.base;
  }

  async token(): Promise<string> {
    const token = await this.deps.secrets(this.deps.tokenSecret);
    if (token === undefined || token === "") throw this.deps.makeError(`GitLab: Das Secret ${this.deps.tokenSecret} ist nicht gesetzt (QUINE_DATA_DIR/.env)`);
    return token;
  }

  private doFetch(): typeof fetch {
    if (this.deps.fetch) return this.deps.fetch;
    if (this.deps.caFile !== undefined && this.deps.caFile !== "") this.fetchFn ??= caFetch(this.deps.caFile, this.deps.makeError);
    return this.fetchFn ?? fetch;
  }

  /** Führt `fn` mit Zeitlimit aus; HTTP-Fehler und Netzfehler werden zu Fehlern des Plugins, ohne Token. */
  async call<T>(action: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const token = await this.token();
    void this.baseUrl;
    try {
      return await fn(AbortSignal.timeout(REQUEST_TIMEOUT_MS));
    } catch (error) {
      if (error instanceof HttpFailure) throw this.describe(error, action, token);
      // Eigene Fehler des Plugins (ungültige Eingabe, nicht vorhanden) tragen schon eine klare Meldung.
      if (this.isOwn(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw this.deps.makeError(scrub(`GitLab: ${action} nicht möglich, die API ist nicht erreichbar (${firstLine(message)})`, token));
    }
  }

  private isOwn(error: unknown): boolean {
    const probe = this.deps.makeError("probe");
    return error instanceof Error && error instanceof (probe.constructor as new (...args: never[]) => Error);
  }

  private describe(failure: HttpFailure, action: string, token: string): Error {
    const status = failure.status;
    const hint =
      status === 0
        ? ""
        : status === 401
          ? ` – das Token ist ungültig oder abgelaufen (${this.deps.tokenSecret})`
          : status === 403
            ? ` – dem Token fehlt die Berechtigung (nötig: ${this.deps.rightsHint})`
            : status === 404
              ? " – Repo oder Eintrag nicht gefunden, oder das Token hat darauf keinen Zugriff"
              : status >= 300 && status < 400
                ? " – Weiterleitungen werden nicht verfolgt; baseUrl prüfen (https, ohne Umleitung)"
                : "";
    const code = status === 0 ? "" : ` (HTTP ${status})`;
    return this.deps.makeError(scrub(`GitLab: ${action} fehlgeschlagen${code}: ${firstLine(failure.apiMessage)}${hint}`, token), status === 0 ? undefined : status);
  }

  private url(path: string, query?: RequestOptions["query"]): string {
    const url = new URL(`${baseOf(this.baseUrl)}/api/v4${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    return url.href;
  }

  private async send(method: string, path: string, opts: RequestOptions, accept: string): Promise<Response> {
    const token = await this.token();
    const headers: Record<string, string> = { "PRIVATE-TOKEN": token, Accept: accept, "User-Agent": "quine" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    const init: RequestInit = {
      method,
      headers,
      redirect: "manual",
      signal: opts.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    };
    const response = await this.doFetch()(this.url(path, opts.query), init);
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new HttpFailure(response.status, "Weiterleitung");
    }
    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      try {
        const { bytes } = await readBody(response, 64 * 1024, false);
        const text = bytes.toString("utf8");
        try {
          const data = JSON.parse(text) as { message?: unknown; error?: unknown };
          // GitLab: `message` ist ein Text, eine Liste oder ein Objekt (Feldfehler); `error` ein Text (z. B. 401 „invalid_token“).
          const m = data.message ?? data.error;
          if (typeof m === "string" && m !== "") message = m;
          else if (m !== null && typeof m === "object") message = JSON.stringify(m);
        } catch {
          if (text.trim() !== "") message = text;
        }
      } catch {
        // Fehlertext nicht lesbar: es bleibt bei „HTTP n“.
      }
      throw new HttpFailure(response.status, message);
    }
    return response;
  }

  /** JSON-Anfrage; `data` ist `undefined` bei leerer Antwort (z. B. 204). */
  async json<T = unknown>(method: string, path: string, opts: RequestOptions = {}): Promise<ApiResponse<T>> {
    const response = await this.send(method, path, opts, "application/json");
    const { bytes } = await readBody(response, MAX_JSON_BYTES, false);
    const text = bytes.toString("utf8");
    let data: unknown;
    if (text.trim() !== "") {
      try {
        data = JSON.parse(text);
      } catch {
        throw new HttpFailure(0, "Antwort ist kein JSON");
      }
    }
    return { status: response.status, data: data as T, headers: response.headers };
  }

  get<T = unknown>(path: string, query?: RequestOptions["query"], signal?: AbortSignal): Promise<ApiResponse<T>> {
    return this.json<T>("GET", path, { ...(query ? { query } : {}), ...(signal ? { signal } : {}) });
  }

  /** Nur das Ende einer Textantwort (Logs), höchstens `maxBytes`; `cut`: es wurde etwas abgeschnitten. */
  async tailText(path: string, maxBytes: number, signal?: AbortSignal): Promise<{ text: string; cut: boolean }> {
    const response = await this.send("GET", path, { ...(signal ? { signal } : {}) }, "text/plain, */*");
    const { bytes, cut } = await readBody(response, maxBytes, true);
    return { text: bytes.toString("utf8").replace(/^\uFFFD+/, ""), cut };
  }

  /**
   * Alle Seiten einer Liste (höchstens `maxItems` Einträge). Weiter geht es, solange `x-next-page` gesetzt ist bzw. die Antwort einen
   * `next`-Link hat; fehlt beides, hilft die Seitengröße (volle Seite = vielleicht weitere). `pick` holt die Liste aus der Antwort (Standard: die Antwort selbst).
   */
  async paginate<T>(path: string, query: Record<string, string | number | undefined>, opts: { maxItems: number; signal?: AbortSignal; pick?: (data: unknown) => unknown[] } = { maxItems: 1000 }): Promise<T[]> {
    const out: T[] = [];
    const pick = opts.pick ?? ((d: unknown) => (Array.isArray(d) ? d : []));
    for (let page = 1; page <= MAX_PAGES && out.length < opts.maxItems; page++) {
      const res = await this.get(path, { ...query, per_page: PAGE_SIZE, page }, opts.signal);
      const items = pick(res.data) as T[];
      out.push(...items);
      // GitLab: `x-next-page` ist auf der letzten Seite leer; sonst der `next`-Link; fehlt beides, hilft die Seitengröße.
      const nextPage = res.headers.get("x-next-page");
      const link = res.headers.get("link");
      const more = nextPage !== null ? nextPage.trim() !== "" : link !== null ? /rel="next"/.test(link) : items.length >= PAGE_SIZE;
      if (items.length === 0 || !more) break;
    }
    return out.slice(0, opts.maxItems);
  }
}

/** Pfad mit je Teil kodierten Segmenten, Schrägstriche bleiben (Branch-Namen wie `quine-wip/abc`). */
export function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}
