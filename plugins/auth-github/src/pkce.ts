import { createHash, createHmac } from "node:crypto";

/**
 * PKCE ohne eigenen Speicher: Der Verifier wird aus dem `state` und dem Client-Secret abgeleitet
 * (`base64url(HMAC-SHA256(secret, "quine-pkce:" + state))`, 43 Zeichen, gültig nach RFC 7636).
 * Wer das Secret nicht kennt, kann ihn nicht berechnen.
 */
export function deriveVerifier(clientSecret: string, state: string): string {
  return createHmac("sha256", clientSecret).update(`quine-pkce:${state}`).digest("base64url");
}

/** `code_challenge` für die Methode S256: `base64url(SHA256(verifier))`. */
export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}
