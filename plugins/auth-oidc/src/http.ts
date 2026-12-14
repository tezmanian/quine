import { readFileSync } from "node:fs";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import { isAllowedScheme } from "./config.js";
import { AuthError } from "./errors.js";

export const REQUEST_TIMEOUT_MS = 15_000;
/** Größte Antwort (Discovery, JWKS, Token-Antwort), die das Plugin liest. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

export interface HttpOptions {
  /** Der Issuer; nur dessen Host (mit Port) wird angesprochen. */
  issuer: string;
  caFile?: string | undefined;
  timeoutMs?: number;
  maxBytes?: number;
  /** Tests: eigenes fetch (sonst global bzw. mit caFile `node:https`) */
  fetchImpl?: typeof fetch;
}

export interface HttpResult {
  status: number;
  text: string;
}

function firstLine(text: string): string {
  return (text.split("\n")[0] ?? "").slice(0, 200);
}

/**
 * `fetch` mit eigenem CA-Zertifikat (Node-Bordmittel, kein Fremdpaket). Die Systemzertifikate bleiben gültig;
 * die TLS-Prüfung ist nie abgeschaltet. Die Datei wird erst beim ersten Aufruf gelesen. Weiterleitungen werden nicht verfolgt.
 */
export function caFetch(caFile: string): typeof fetch {
  let agent: HttpsAgent | undefined;
  const getAgent = (): HttpsAgent => {
    if (agent) return agent;
    let pem: string;
    try {
      pem = readFileSync(caFile, "utf8");
    } catch {
      throw new AuthError(`OIDC: caFile ${caFile} ist nicht lesbar`);
    }
    if (!pem.includes("BEGIN CERTIFICATE")) throw new AuthError(`OIDC: caFile ${caFile} enthält kein PEM-Zertifikat`);
    agent = new HttpsAgent({ ca: [...rootCertificates, pem], keepAlive: false });
    return agent;
  };
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.protocol !== "https:") return fetch(input as string | URL, init); // Loopback-http braucht keine CA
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

/**
 * Netzzugriff des Plugins mit SSRF-Schutz: nur der Host des Issuer, https (http nur Loopback), keine Weiterleitungen,
 * Zeitlimit, Größenbegrenzung der Antwort. Meldungen enthalten nie Secrets (der Aufrufer reicht nur Adressen ohne Zugangsdaten herein).
 */
export class OidcHttp {
  private readonly host: string;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;

  constructor(opts: HttpOptions) {
    this.host = new URL(opts.issuer).host;
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.maxBytes = opts.maxBytes ?? MAX_RESPONSE_BYTES;
    this.fetchFn = opts.fetchImpl ?? (opts.caFile !== undefined && opts.caFile !== "" ? caFetch(opts.caFile) : (fetch as typeof fetch));
  }

  /** Ob die URL auf dem Host des Issuer liegt und ein erlaubtes Schema hat. */
  isAllowed(url: URL): boolean {
    return isAllowedScheme(url) && url.host === this.host && url.username === "" && url.password === "";
  }

  async request(rawUrl: string, init: { method?: "GET" | "POST"; headers?: Record<string, string>; body?: string }, what: string): Promise<HttpResult> {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      throw new AuthError(`OIDC: ${what} nicht möglich (ungültige Adresse)`);
    }
    if (!this.isAllowed(url)) throw new AuthError(`OIDC: ${what} nicht möglich: ${url.host} ist nicht der Host des Issuer oder nicht https`);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      let res: Response;
      try {
        res = await this.fetchFn(url.toString(), { ...init, redirect: "manual", signal: controller.signal });
      } catch (e) {
        if (e instanceof AuthError) throw e;
        if (controller.signal.aborted) throw new AuthError(`OIDC: ${what} nicht möglich, ${url.host} antwortet nicht rechtzeitig`);
        throw new AuthError(`OIDC: ${what} nicht möglich, ${url.host} ist nicht erreichbar (${firstLine(e instanceof Error ? e.message : String(e)).replace(/[^\w .:/@()-]/g, "")})`);
      }
      if (res.status >= 300 && res.status < 400) {
        void res.body?.cancel().catch(() => {});
        throw new AuthError(`OIDC: ${what} fehlgeschlagen (unerwartete Weiterleitung, HTTP ${res.status}); Weiterleitungen werden nicht verfolgt`);
      }
      let text: string;
      try {
        text = await this.readLimited(res);
      } catch (e) {
        if (e instanceof AuthError) throw e;
        if (controller.signal.aborted) throw new AuthError(`OIDC: ${what} nicht möglich, ${url.host} antwortet nicht rechtzeitig`);
        throw new AuthError(`OIDC: ${what} nicht möglich, die Antwort von ${url.host} ist abgebrochen`);
      }
      return { status: res.status, text };
    } finally {
      clearTimeout(timer);
    }
  }

  private async readLimited(res: Response): Promise<string> {
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > this.maxBytes) {
      void res.body?.cancel().catch(() => {});
      throw new AuthError("OIDC: Die Antwort des Anbieters ist zu groß");
    }
    if (!res.body) return "";
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > this.maxBytes) {
        void reader.cancel().catch(() => {});
        throw new AuthError("OIDC: Die Antwort des Anbieters ist zu groß");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  /** GET mit JSON-Antwort; jeder Status außer 2xx ist ein Fehler. */
  async getJson(url: string, what: string): Promise<unknown> {
    const r = await this.request(url, { method: "GET", headers: { Accept: "application/json" } }, what);
    if (r.status < 200 || r.status >= 300) throw new AuthError(`OIDC: ${what} fehlgeschlagen (HTTP ${r.status})`);
    try {
      return JSON.parse(r.text);
    } catch {
      throw new AuthError(`OIDC: ${what} lieferte keine gültige Antwort (kein JSON)`);
    }
  }
}
