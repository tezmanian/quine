import { createPublicKey, createVerify, type JsonWebKey, type KeyObject } from "node:crypto";

/**
 * Prüfung des Bearer-Tokens, mit dem das Bot Framework eine Aktivität anliefert. Das Token ist die einzige Authentisierung des Eingangs:
 * Jeder Mangel lehnt ab (fail closed). Die Prüfung ist eine reine Funktion über eine übergebene Schlüsselmenge; der Abruf der Schlüssel
 * (`createKeyProvider`) ist davon getrennt.
 */

export const ISSUER = "https://api.botframework.com";
export const OPENID_METADATA_URL = "https://login.botframework.com/v1/.well-known/openidconfiguration";
export const CLOCK_SKEW_SECONDS = 300;
const MAX_TOKEN_LENGTH = 8192;

export type Keys = ReadonlyMap<string, JsonWebKey>;
export type Verdict = { ok: true } | { ok: false; reason: string };

export interface VerifyOptions {
  keys: Keys;
  /** App-ID des Bots (Audience) */
  appId: string;
  /** `serviceUrl` der Aktivität; der Claim `serviceurl` muss übereinstimmen */
  serviceUrl: string | undefined;
  /** Sekunden seit 1970 */
  now: number;
  /** Kanal der Aktivität; der Schlüssel muss ihn über `endorsements` bestätigen */
  channelId: string;
}

const b64 = (s: string): Buffer => Buffer.from(s, "base64url");
const normUrl = (u: string): string => u.replace(/\/+$/, "").toLowerCase();

function parsePart(part: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(b64(part).toString("utf8"));
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Liest `Bearer <jwt>` und gibt die Teile zurück; `undefined` bei falscher Form. */
function split(authorization: string | undefined): { header: Record<string, unknown>; payload: Record<string, unknown>; signed: string; signature: Buffer } | undefined {
  if (authorization === undefined) return undefined;
  const m = /^Bearer ([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(authorization);
  if (!m || authorization.length > MAX_TOKEN_LENGTH) return undefined;
  const header = parsePart(m[1] as string);
  const payload = parsePart(m[2] as string);
  if (header === undefined || payload === undefined) return undefined;
  return { header, payload, signed: `${m[1]}.${m[2]}`, signature: b64(m[3] as string) };
}

/** `kid` aus dem Kopf des Tokens (ohne Prüfung), um die passenden Schlüssel zu laden */
export function tokenKid(authorization: string | undefined): string | undefined {
  const kid = split(authorization)?.header["kid"];
  return typeof kid === "string" ? kid : undefined;
}

export function verifyBearer(authorization: string | undefined, options: VerifyOptions): Verdict {
  if (options.appId === "") return { ok: false, reason: "App-ID nicht gesetzt" };
  const token = split(authorization);
  if (token === undefined) return { ok: false, reason: "Token fehlt oder hat falsche Form" };
  const { header, payload } = token;
  if (header["alg"] !== "RS256") return { ok: false, reason: "Algorithmus nicht erlaubt" };
  const kid = header["kid"];
  const jwk = typeof kid === "string" ? options.keys.get(kid) : undefined;
  if (jwk === undefined) return { ok: false, reason: "Unbekannter Schlüssel" };
  let key: KeyObject;
  try {
    key = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    return { ok: false, reason: "Schlüssel unbrauchbar" };
  }
  const endorsements = (jwk as { endorsements?: unknown }).endorsements;
  if (!Array.isArray(endorsements) || !endorsements.includes(options.channelId)) return { ok: false, reason: "Schlüssel nicht für Kanal bestätigt" };
  const valid = createVerify("RSA-SHA256").update(token.signed).verify(key, token.signature);
  if (!valid) return { ok: false, reason: "Signatur ungültig" };
  if (payload["iss"] !== ISSUER) return { ok: false, reason: "Aussteller falsch" };
  if (payload["aud"] !== options.appId) return { ok: false, reason: "Audience falsch" };
  const exp = payload["exp"];
  if (typeof exp !== "number" || exp + CLOCK_SKEW_SECONDS < options.now) return { ok: false, reason: "Token abgelaufen" };
  const nbf = payload["nbf"];
  if (nbf !== undefined && (typeof nbf !== "number" || nbf - CLOCK_SKEW_SECONDS > options.now)) return { ok: false, reason: "Token noch nicht gültig" };
  const claim = payload["serviceurl"];
  if (typeof claim !== "string" || options.serviceUrl === undefined || normUrl(claim) !== normUrl(options.serviceUrl)) return { ok: false, reason: "serviceurl stimmt nicht" };
  return { ok: true };
}

export type KeyProvider = (kid: string | undefined) => Promise<Keys>;

export interface KeyProviderOptions {
  fetch?: typeof fetch;
  /** Millisekunden */
  now?: () => number;
  /** Mindestabstand zwischen zwei Abrufen */
  minIntervalMs?: number;
}

/**
 * Schlüssel aus den OpenID-Metadaten des Bot Frameworks. Zwischengespeichert; bei unbekannter `kid` ein neuer Abruf, höchstens im
 * Mindestabstand. `jwks_uri` muss auf demselben Host liegen wie die Metadaten.
 */
export function createKeyProvider(options: KeyProviderOptions = {}): KeyProvider {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const minInterval = options.minIntervalMs ?? 60_000;
  let keys: Keys = new Map();
  let last = Number.NEGATIVE_INFINITY;
  const load = async (): Promise<Keys> => {
    const meta = await doFetch(OPENID_METADATA_URL, { redirect: "error" });
    if (!meta.ok) throw new Error(`OpenID-Metadaten: HTTP ${meta.status}`);
    const uri = ((await meta.json()) as { jwks_uri?: unknown }).jwks_uri;
    if (typeof uri !== "string" || new URL(uri).protocol !== "https:" || new URL(uri).host !== new URL(OPENID_METADATA_URL).host) throw new Error("OpenID-Metadaten: jwks_uri nicht erlaubt");
    const res = await doFetch(uri, { redirect: "error" });
    if (!res.ok) throw new Error(`Schlüssel: HTTP ${res.status}`);
    const body = (await res.json()) as { keys?: (JsonWebKey & { kid?: string })[] };
    const map = new Map<string, JsonWebKey>();
    for (const k of body.keys ?? []) if (typeof k.kid === "string" && k.kty === "RSA") map.set(k.kid, k);
    return map;
  };
  return async (kid) => {
    if (kid !== undefined && keys.has(kid)) return keys;
    if (now() - last < minInterval && keys.size > 0) return keys;
    last = now();
    keys = await load();
    return keys;
  };
}
