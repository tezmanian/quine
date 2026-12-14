import { timingSafeEqual, verify } from "node:crypto";
import { AuthError } from "./errors.js";
import type { JwksCache, SigAlg } from "./jwks.js";

/** Toleranz für iat und nbf (Uhrenabweichung) in Sekunden */
export const CLOCK_TOLERANCE_S = 60;
const MAX_TOKEN_LENGTH = 16 * 1024;
const ALLOWED_ALGS: readonly string[] = ["RS256", "ES256"];

export interface IdTokenCheck {
  issuer: string;
  clientId: string;
  nonce: string;
  now: () => number;
}

export type Claims = Record<string, unknown>;

const bad = (why: string): AuthError => new AuthError(`OIDC: Das ID-Token ist ungültig (${why})`);

function decodePart(part: string, what: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(part)) throw bad(`${what} ist nicht base64url`);
  return Buffer.from(part, "base64url");
}

function decodeJson(part: string, what: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(decodePart(part, what)).toString("utf8"));
  } catch {
    throw bad(`${what} ist kein JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw bad(`${what} ist kein Objekt`);
  return value as Record<string, unknown>;
}

function equalConstantTime(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Prüft ein ID-Token: erlaubt sind nur RS256 und ES256 (`none` und `HS*` werden immer abgelehnt); der Schlüssel kommt ausschließlich
 * aus dem JWKS (`jwk`, `jku`, `x5u` im Header werden ignoriert). Geprüft werden Signatur, iss, aud (bei mehreren zusätzlich azp),
 * exp, iat/nbf (mit Toleranz) und nonce. Liefert die Claims.
 */
export async function verifyIdToken(token: string, jwks: JwksCache, check: IdTokenCheck): Promise<Claims> {
  if (token.length > MAX_TOKEN_LENGTH) throw bad("zu lang");
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] === "" || parts[1] === "") throw bad("kein JWT in kompakter Form");
  const [h, p, s] = parts as [string, string, string];
  const header = decodeJson(h, "Header");
  const alg = header["alg"];
  if (typeof alg !== "string" || !ALLOWED_ALGS.includes(alg)) throw bad("Algorithmus nicht erlaubt; erlaubt sind nur RS256 und ES256");
  if (header["crit"] !== undefined) throw bad("nicht unterstützte Header-Erweiterung (crit)");
  const kid = header["kid"];
  if (kid !== undefined && typeof kid !== "string") throw bad("kid ist kein Text");

  const key = await jwks.keyFor(kid, alg as SigAlg);
  const signature = decodePart(s, "Signatur");
  const data = Buffer.from(`${h}.${p}`, "ascii");
  let ok = false;
  try {
    if (alg === "ES256") {
      ok = signature.length === 64 && verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, signature);
    } else {
      ok = verify("sha256", data, key, signature);
    }
  } catch {
    ok = false;
  }
  if (!ok) throw bad("Signatur stimmt nicht");

  const claims = decodeJson(p, "Payload");
  if (claims["iss"] !== check.issuer) throw bad("Aussteller (iss) passt nicht");
  const aud = claims["aud"];
  const audiences = typeof aud === "string" ? [aud] : Array.isArray(aud) && aud.every((a) => typeof a === "string") ? (aud as string[]) : undefined;
  if (audiences === undefined || !audiences.includes(check.clientId)) throw bad("Zielgruppe (aud) passt nicht");
  const azp = claims["azp"];
  if (azp !== undefined && azp !== check.clientId) throw bad("azp passt nicht");
  if (audiences.length > 1 && azp !== check.clientId) throw bad("bei mehreren Zielgruppen fehlt azp");

  const nowS = Math.floor(check.now() / 1000);
  const exp = claims["exp"];
  if (typeof exp !== "number" || !Number.isFinite(exp)) throw bad("exp fehlt");
  if (nowS >= exp) throw bad("abgelaufen");
  const iat = claims["iat"];
  if (typeof iat !== "number" || !Number.isFinite(iat)) throw bad("iat fehlt");
  if (iat > nowS + CLOCK_TOLERANCE_S) throw bad("iat liegt in der Zukunft");
  const nbf = claims["nbf"];
  if (nbf !== undefined) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) throw bad("nbf ist ungültig");
    if (nbf > nowS + CLOCK_TOLERANCE_S) throw bad("noch nicht gültig (nbf)");
  }
  const nonce = claims["nonce"];
  if (typeof nonce !== "string" || !equalConstantTime(nonce, check.nonce)) throw bad("nonce passt nicht");
  const sub = claims["sub"];
  if (typeof sub !== "string" || sub === "") throw bad("sub fehlt");
  return claims;
}
