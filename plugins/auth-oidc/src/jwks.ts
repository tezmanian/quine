import { createPublicKey, type JsonWebKey, type KeyObject } from "node:crypto";
import { AuthError } from "./errors.js";
import type { OidcHttp } from "./http.js";

export const JWKS_TTL_MS = 10 * 60_000;
/** Mindestabstand zwischen zwei Abrufen des JWKS (Schutz vor Abruf bei jeder unbekannten kid). */
export const JWKS_MIN_INTERVAL_MS = 30_000;

export type SigAlg = "RS256" | "ES256";

type Jwk = JsonWebKey & { kid?: string; use?: string; alg?: string; key_ops?: string[] };

/** JWKS des Anbieters, im Arbeitsspeicher zwischengespeichert. Schlüssel kommen nur von hier, nie aus dem Token. */
export class JwksCache {
  private keys: Jwk[] = [];
  private fetchedAt: number | undefined;

  constructor(
    private readonly http: OidcHttp,
    private readonly jwksUri: () => Promise<string>,
    private readonly now: () => number,
  ) {}

  private async load(): Promise<void> {
    const body = await this.http.getJson(await this.jwksUri(), "Abruf des JWKS");
    const list = typeof body === "object" && body !== null ? (body as { keys?: unknown }).keys : undefined;
    if (!Array.isArray(list)) throw new AuthError("OIDC: Das JWKS des Anbieters enthält keine Schlüsselliste");
    this.keys = list.filter((k): k is Jwk => typeof k === "object" && k !== null && !Array.isArray(k));
    this.fetchedAt = this.now();
  }

  private candidates(kid: string | undefined, alg: SigAlg): Jwk[] {
    const kty = alg === "RS256" ? "RSA" : "EC";
    return this.keys.filter((k) => {
      if (k.kty !== kty) return false;
      if (k.use !== undefined && k.use !== "sig") return false;
      if (k.alg !== undefined && k.alg !== alg) return false;
      if (alg === "ES256" && k.crv !== "P-256") return false;
      if (kid !== undefined) return k.kid === kid;
      return true;
    });
  }

  /** Öffentlicher Schlüssel zu `kid` und `alg`; bei unbekannter kid einmal nachladen (mit Mindestabstand). */
  async keyFor(kid: string | undefined, alg: SigAlg): Promise<KeyObject> {
    const stale = this.fetchedAt === undefined || this.now() - this.fetchedAt >= JWKS_TTL_MS;
    if (stale) await this.load();
    let found = this.candidates(kid, alg);
    if (this.pick(found, kid) === undefined && this.fetchedAt !== undefined && !stale && this.now() - this.fetchedAt >= JWKS_MIN_INTERVAL_MS) {
      await this.load();
      found = this.candidates(kid, alg);
    }
    const jwk = this.pick(found, kid);
    if (jwk === undefined) throw new AuthError("OIDC: Das ID-Token ist mit einem unbekannten Schlüssel signiert (kid nicht im JWKS des Anbieters)");
    try {
      return createPublicKey({ key: jwk as JsonWebKey, format: "jwk" });
    } catch {
      throw new AuthError("OIDC: Der Signaturschlüssel im JWKS des Anbieters ist ungültig");
    }
  }

  /** Ohne kid im Token ist nur ein eindeutiger Schlüssel zulässig. */
  private pick(found: Jwk[], kid: string | undefined): Jwk | undefined {
    if (kid !== undefined) return found[0];
    return found.length === 1 ? found[0] : undefined;
  }
}
