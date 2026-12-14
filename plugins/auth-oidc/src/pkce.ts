import { createHash, createHmac } from "node:crypto";

/**
 * PKCE und nonce ohne eigenen Speicher: beide werden aus dem `state` und dem Client-Secret abgeleitet
 * (`base64url(HMAC-SHA256(secret, "<Domäne>:" + state))`, 43 Zeichen). Die Domänen unterscheiden sich, damit
 * Verifier und nonce nie gleich sind. Wer das Secret nicht kennt, kann beides nicht berechnen.
 */
export function deriveVerifier(clientSecret: string, state: string): string {
  return createHmac("sha256", clientSecret).update(`quine-pkce:${state}`).digest("base64url");
}

export function deriveNonce(clientSecret: string, state: string): string {
  return createHmac("sha256", clientSecret).update(`quine-nonce:${state}`).digest("base64url");
}

/** `code_challenge` für die Methode S256: `base64url(SHA256(verifier))`. */
export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}
