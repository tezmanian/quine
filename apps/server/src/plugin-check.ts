import { readFileSync } from "node:fs";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { rootCertificates } from "node:tls";
import type { Logger } from "@quine/plugin-sdk";
import { scrubText } from "./mcp/limits.js";

/**
 * Verbindungstest eines Plugins für Gitea oder GitLab (Entscheidung 0041, Baustein E): Ist die Instanz erreichbar, welche Version
 * läuft, ist das Token gültig, hat es die Mindestrechte? Muster wie der Repo-Verbindungstest (`repo-check.ts`, #319).
 *
 * Sicherheit:
 * - Das Ziel ist ausschließlich die `baseUrl` aus der gespeicherten Konfiguration (`plugins.json`); der Aufruf liefert nur den
 *   Plugin-Namen, nie Adresse, Pfad oder Token. Das Token liest allein der Server aus dem Secret des Plugins.
 * - Nur GET, mit Zeitlimit für den ganzen Test, Antwortgröße begrenzt, Weiterleitungen nie verfolgt (das Token geht nie an einen
 *   anderen Host), TLS-Prüfung nie aus (eigenes CA-Zertifikat nur zusätzlich, wie im Plugin).
 * - Zurück gehen nur feste, gekürzte Texte; Rohantworten der Instanz erscheinen nie. Version und Benutzername der Instanz sind
 *   fremde Daten: auf eine kleine Zeichenmenge gekürzt, von der UI nur als Text gezeigt. Alle Texte laufen durch `scrubText`.
 * - Im Log stehen nur Plugin, Code und Dauer.
 *
 * Der Server importiert keine Plugins: `parseBaseUrl` und `caFetch` sind kleine Kopien der Clients in `plugins/scm-gitea` und
 * `plugins/tracker-gitea-issues` (Spiegel-Test: `plugin-check.test.ts`); Änderungen dort immer auch hier prüfen.
 */

export const PLUGIN_CHECK_CODES = [
  "disabled",
  "forbidden",
  "insufficient_scope",
  "invalid_url",
  "not_configured",
  "not_found",
  "ok",
  "redirect",
  "secret_missing",
  "timeout",
  "tls_error",
  "unauthorized",
  "unreachable",
  "unsupported_plugin",
] as const;
export type PluginCheckCode = (typeof PLUGIN_CHECK_CODES)[number];

export type PluginCheckPartId = "reachable" | "rights" | "token" | "version";
/** `ok` bestanden, `failed` nicht bestanden, `unknown` nicht prüfbar (kein Fehler), `skipped` nicht geprüft (früherer Fehler) */
export type PluginCheckPartStatus = "failed" | "ok" | "skipped" | "unknown";

export interface PluginCheckPart {
  id: PluginCheckPartId;
  status: PluginCheckPartStatus;
  /** fester Text, nie eine Rohantwort der Instanz */
  text: string;
}

export interface PluginCheckResult {
  name: string;
  ok: boolean;
  code: PluginCheckCode;
  text: string;
  /** Version der Instanz (gekürzt) */
  version?: string;
  /** Anmeldename des Tokens auf der Instanz (gekürzt) */
  user?: string;
  checks: PluginCheckPart[];
}

type System = "gitea" | "gitlab";
type Kind = "scm" | "tracker";

/** Plugins, die der Test kennt (Namen laut Entscheidung 0041; die GitLab-Plugins folgen mit den Bausteinen B und C). */
const SUPPORTED: Record<string, { system: System; kind: Kind }> = {
  "@quine/plugin-scm-gitea": { system: "gitea", kind: "scm" },
  "@quine/plugin-scm-gitlab": { system: "gitlab", kind: "scm" },
  "@quine/plugin-tracker-gitea-issues": { system: "gitea", kind: "tracker" },
  "@quine/plugin-tracker-gitlab-issues": { system: "gitlab", kind: "tracker" },
};

export function isSupportedCheckPlugin(name: string): boolean {
  return Object.hasOwn(SUPPORTED, name);
}

export const DEFAULT_PLUGIN_CHECK_TIMEOUT_MS = 10_000;
/** Größte Antwort, die der Test liest */
const MAX_BODY_BYTES = 64 * 1024;

export interface PluginCheckDeps {
  /** Wert des Secrets (Umgebung); nur hier, nie aus dem Request */
  secret: (name: string) => string | undefined;
  /** Weitere bekannte Werte, die nie in einer Ausgabe stehen dürfen */
  knownSecrets?: () => readonly string[];
  /** Nur für Tests: andere `fetch`-Funktion (dann gilt `caFile` nicht) */
  fetch?: typeof fetch;
  timeoutMs?: number;
  log?: Pick<Logger, "info">;
  /** Dauer in Millisekunden (Tests: festen Wert) */
  clock?: () => number;
}

export interface PluginCheckInput {
  name: string;
  /** gespeicherte Konfiguration des Plugins (`plugins.json`) */
  config: Record<string, unknown>;
  /** Secrets laut Manifest (`permissions.secrets`) */
  secretNames: readonly string[];
  /** Schalter `pluginConnectionTest.enabled` */
  enabled: boolean;
}

// ---- baseUrl und CA (Kopie der Plugin-Clients)

/** Wie `parseBaseUrl` im Gitea-Plugin: https; http nur für localhost; ohne Zugangsdaten, Anfrage, Anker. `undefined` = ungültig. */
export function parseBaseUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return undefined;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return undefined;
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.search !== "" || url.hash !== "") return undefined;
  url.pathname = url.pathname.replace(/\/+$/, "");
  return url;
}

class CaFileError extends Error {}

/** Wie `caFetch` im Gitea-Plugin: `node:https` mit zusätzlichem CA-Zertifikat, Systemzertifikate bleiben, Prüfung nie aus. */
function caFetch(caFile: string): typeof fetch {
  let agent: HttpsAgent | undefined;
  const getAgent = (): HttpsAgent => {
    if (agent) return agent;
    let pem: string;
    try {
      pem = readFileSync(caFile, "utf8");
    } catch {
      throw new CaFileError("caFile nicht lesbar");
    }
    if (!pem.includes("BEGIN CERTIFICATE")) throw new CaFileError("caFile ohne PEM-Zertifikat");
    agent = new HttpsAgent({ ca: [...rootCertificates, pem], keepAlive: false });
    return agent;
  };
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.protocol !== "https:") return Promise.reject(new CaFileError("caFile gilt nur für https"));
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
      const req = httpsRequest(url, { method: "GET", headers, agent: a, ...(init?.signal ? { signal: init.signal } : {}) }, (res) => {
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
      req.end();
    });
  }) as typeof fetch;
}

// ---- Hilfen

/** Fehlercodes von Node/OpenSSL, die auf das Zertifikat hinweisen */
const TLS_CODES = /^(CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_(GET|VERIFY)_|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH|EPROTO)/;

function errorCodeOf(error: unknown): string {
  let current: unknown = error;
  for (let i = 0; i < 4 && current !== null && typeof current === "object"; i++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return "";
}

/** Nur harmlose Zeichen, höchstens 60: Version und Benutzername kommen von der Instanz. */
function plain(value: unknown, max = 60): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[^\p{L}\p{N}._+~@ -]/gu, "").trim().slice(0, max);
  return cleaned === "" ? undefined : cleaned;
}

interface Reply {
  status: number;
  /** nur gesetzt, wenn die Antwort ein JSON-Objekt oder -Array war */
  json?: unknown;
}

class Stop extends Error {
  constructor(
    readonly code: PluginCheckCode,
    readonly fixedText: string,
  ) {
    super(code);
  }
}

async function readLimited(response: Response): Promise<string | undefined> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BODY_BYTES) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

const TEXTS = {
  ok: "Verbindung in Ordnung",
  disabled: "Der Verbindungstest ist ausgeschaltet (Einstellung pluginConnectionTest.enabled)",
  not_configured: "baseUrl fehlt in der Konfiguration des Plugins",
  invalid_url: "baseUrl ist ungültig (https, ohne Zugangsdaten; http nur für localhost)",
  secret_missing: "Das Secret mit dem Token ist nicht gesetzt",
  unsupported_plugin: "Für dieses Plugin gibt es keinen Verbindungstest",
  timeout: "Die Instanz hat nicht rechtzeitig geantwortet",
  unreachable: "Die Instanz ist nicht erreichbar",
  tls_error: "Das TLS-Zertifikat der Instanz wird nicht akzeptiert (eigene CA: caFile)",
  redirect: "Die Instanz leitet um; Weiterleitungen werden nicht verfolgt, baseUrl prüfen",
  not_found: "Unter dieser Adresse liegt keine passende API (baseUrl prüfen)",
  unauthorized: "Das Token ist ungültig oder abgelaufen",
  forbidden: "Dem Token fehlt die Berechtigung",
  insufficient_scope: "Dem Token fehlt ein Recht",
} satisfies Record<PluginCheckCode, string>;

const PART_ORDER: PluginCheckPartId[] = ["reachable", "version", "token", "rights"];

/** Führt den Verbindungstest aus. Wirft nie; Zugangsdaten stehen weder im Ergebnis noch im Log. */
export async function checkPluginConnection(deps: PluginCheckDeps, input: PluginCheckInput): Promise<PluginCheckResult> {
  const clock = deps.clock ?? Date.now;
  const started = clock();
  const token = ((): string | undefined => {
    const name = input.secretNames[0];
    return name === undefined ? undefined : deps.secret(name);
  })();
  const parts = new Map<PluginCheckPartId, PluginCheckPart>();
  const state: { version?: string; user?: string } = {};
  const known = (): string[] => {
    const out = [...(deps.knownSecrets?.() ?? [])];
    if (token) out.push(token, Buffer.from(token).toString("base64"), Buffer.from(`x-access-token:${token}`).toString("base64"), Buffer.from(`:${token}`).toString("base64"));
    return out;
  };
  const clean = (text: string): string => scrubText(text, known());

  const finish = (code: PluginCheckCode, text: string = TEXTS[code]): PluginCheckResult => {
    const checks = PART_ORDER.map((id): PluginCheckPart => parts.get(id) ?? { id, status: "skipped", text: "" });
    const result: PluginCheckResult = {
      name: input.name,
      ok: code === "ok",
      code,
      text: clean(text),
      checks: checks.map((p) => ({ ...p, text: clean(p.text) })),
    };
    if (state.version !== undefined) result.version = clean(state.version);
    if (state.user !== undefined) result.user = clean(state.user);
    deps.log?.info("Plugin-Verbindungstest", { plugin: input.name, code, dauerMs: clock() - started });
    return result;
  };

  const target = Object.hasOwn(SUPPORTED, input.name) ? SUPPORTED[input.name] : undefined;
  if (!target) return finish("unsupported_plugin");
  if (!input.enabled) return finish("disabled");
  const baseRaw = input.config["baseUrl"];
  if (typeof baseRaw !== "string" || baseRaw.trim() === "") return finish("not_configured");
  const base = parseBaseUrl(baseRaw);
  if (!base) return finish("invalid_url");
  if (token === undefined || token === "") return finish("secret_missing");

  const caFile = typeof input.config["caFile"] === "string" && input.config["caFile"] !== "" ? input.config["caFile"] : undefined;
  const doFetch: typeof fetch = deps.fetch ?? (caFile !== undefined ? caFetch(caFile) : fetch);
  const signal = AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_PLUGIN_CHECK_TIMEOUT_MS);
  const prefix = target.system === "gitea" ? "/api/v1" : "/api/v4";
  const headers: Record<string, string> = target.system === "gitea" ? { Authorization: `token ${token}` } : { "PRIVATE-TOKEN": token };

  /** Ein GET an die `baseUrl` der Konfiguration; wirft `Stop` bei Netz-, TLS-, Zeit- und Weiterleitungsfehlern. */
  const get = async (path: string): Promise<Reply> => {
    const url = `${base.origin}${base.pathname.replace(/\/+$/, "")}${prefix}${path}`;
    let response: Response;
    try {
      response = await doFetch(url, { method: "GET", headers: { ...headers, Accept: "application/json", "User-Agent": "quine" }, redirect: "manual", signal });
    } catch (error) {
      if (signal.aborted || (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"))) throw new Stop("timeout", TEXTS.timeout);
      if (error instanceof CaFileError) throw new Stop("tls_error", `${TEXTS.tls_error} – ${error.message}`);
      if (TLS_CODES.test(errorCodeOf(error))) throw new Stop("tls_error", TEXTS.tls_error);
      throw new Stop("unreachable", TEXTS.unreachable);
    }
    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Stop("redirect", TEXTS.redirect);
    }
    let raw: string | undefined;
    try {
      raw = await readLimited(response);
    } catch {
      throw new Stop(signal.aborted ? "timeout" : "unreachable", signal.aborted ? TEXTS.timeout : TEXTS.unreachable);
    }
    if (raw === undefined) throw new Stop("not_found", TEXTS.not_found);
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      json = undefined;
    }
    return json !== null && typeof json === "object" ? { status: response.status, json } : { status: response.status };
  };
  const obj = (reply: Reply): Record<string, unknown> => (reply.json !== null && typeof reply.json === "object" && !Array.isArray(reply.json) ? (reply.json as Record<string, unknown>) : {});
  const set = (id: PluginCheckPartId, status: PluginCheckPartStatus, text: string): void => void parts.set(id, { id, status, text });

  try {
    // 1. Erreichbarkeit und Version
    const version = await get("/version");
    if (version.status === 401) {
      set("reachable", "ok", "Instanz antwortet");
      set("token", "failed", TEXTS.unauthorized);
      return finish("unauthorized");
    }
    const forbiddenVersion = target.system === "gitlab" && version.status === 403;
    if (!forbiddenVersion && (version.status !== 200 || version.json === undefined)) {
      set("reachable", "failed", TEXTS.not_found);
      return finish("not_found");
    }
    set("reachable", "ok", "Instanz antwortet");
    if (forbiddenVersion) {
      set("version", "unknown", "Die Version ist mit diesem Token nicht lesbar (Hinweis, kein Fehler)");
    } else {
      const raw = plain(obj(version)["version"]);
      if (raw === undefined) {
        set("version", "unknown", "Die Instanz meldet keine Version");
      } else {
        state.version = raw;
        const flavor = target.system === "gitea" && /forgejo/i.test(raw) ? "Forgejo" : target.system === "gitea" ? "Gitea" : "GitLab";
        set("version", "ok", `${flavor} ${raw}`);
      }
    }

    // 2. Token
    const me = await get("/user");
    if (me.status === 401) {
      set("token", "failed", TEXTS.unauthorized);
      return finish("unauthorized");
    }
    if (me.status === 200) {
      const login = plain(obj(me)[target.system === "gitea" ? "login" : "username"]);
      if (login !== undefined) state.user = login;
      set("token", "ok", login !== undefined ? `Token gültig (Benutzer ${login})` : "Token gültig");
    } else {
      // z. B. Projekt-Token bei GitLab oder fehlendes Recht für das Benutzerprofil bei Gitea: weder gültig noch ungültig bewiesen
      set("token", "unknown", "Das Token ließ sich nicht dem Benutzerprofil zuordnen (nicht prüfbar, kein Fehler)");
    }

    // 3. Rechte (nur lesend prüfbar; Schreibrechte zeigen sich erst beim Einsatz)
    if (target.system === "gitea") {
      const probe = target.kind === "scm" ? "/repos/search?limit=1" : "/repos/issues/search?limit=1";
      const need = target.kind === "scm" ? "read:repository" : "read:issue";
      const rights = await get(probe);
      if (rights.status === 401) {
        set("token", "failed", TEXTS.unauthorized);
        return finish("unauthorized");
      }
      if (rights.status === 403) {
        set("rights", "failed", `${TEXTS.insufficient_scope} (${need}; Quine braucht zum Arbeiten Lese- und Schreibzugriff)`);
        return finish("insufficient_scope");
      }
      if (rights.status !== 200) {
        set("rights", "unknown", "Die Rechte ließen sich nicht prüfen (kein Fehler)");
      } else {
        set("rights", "ok", `${need} vorhanden; Schreibrechte sind nur lesend nicht prüfbar`);
      }
    } else {
      const self = await get("/personal_access_tokens/self");
      const scopes = Array.isArray(obj(self)["scopes"]) ? (obj(self)["scopes"] as unknown[]).filter((s): s is string => typeof s === "string").map((s) => plain(s, 30) ?? "") : undefined;
      if (self.status === 200 && scopes) {
        if (scopes.includes("api")) set("rights", "ok", "Scope api vorhanden");
        else {
          set("rights", "failed", `${TEXTS.insufficient_scope} (Scope api; vorhanden: ${scopes.filter(Boolean).join(", ") || "keine"})`);
          return finish("insufficient_scope");
        }
      } else {
        // Projekt- und Gruppen-Tokens kennen den Endpunkt nicht
        set("rights", "unknown", "Die Scopes des Tokens ließen sich nicht lesen (z. B. Projekt-Token; nicht prüfbar, kein Fehler)");
      }
    }
    return finish("ok");
  } catch (error) {
    if (error instanceof Stop) {
      const open = PART_ORDER.find((id) => !parts.has(id));
      if (open) set(open, "failed", error.fixedText);
      return finish(error.code, error.fixedText);
    }
    return finish("unreachable");
  }
}
