import { AuthError } from "./errors.js";
import type { OidcHttp } from "./http.js";

export const DISCOVERY_TTL_MS = 5 * 60_000;

export type ClientAuthMethod = "client_secret_basic" | "client_secret_post";

export interface DiscoveryDocument {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
  clientAuth: ClientAuthMethod;
}

/** Discovery (`{issuer}/.well-known/openid-configuration`), kurz im Arbeitsspeicher zwischengespeichert. */
export class Discovery {
  private cached: { doc: DiscoveryDocument; at: number } | undefined;

  constructor(
    private readonly http: OidcHttp,
    private readonly issuer: string,
    private readonly now: () => number,
  ) {}

  async get(): Promise<DiscoveryDocument> {
    if (this.cached && this.now() - this.cached.at < DISCOVERY_TTL_MS) return this.cached.doc;
    const url = `${this.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const body = await this.http.getJson(url, "Discovery");
    const doc = this.parse(body);
    this.cached = { doc, at: this.now() };
    return doc;
  }

  private parse(body: unknown): DiscoveryDocument {
    if (typeof body !== "object" || body === null || Array.isArray(body)) throw new AuthError("OIDC: Die Discovery-Antwort ist kein JSON-Objekt");
    const b = body as Record<string, unknown>;
    if (b["issuer"] !== this.issuer) throw new AuthError("OIDC: Der Issuer in der Discovery-Antwort stimmt nicht mit dem eingestellten Issuer überein (exakter Vergleich, auch ein abschließender /)");
    const endpoint = (key: string): string => {
      const v = b[key];
      let url: URL | undefined;
      if (typeof v === "string") {
        try {
          url = new URL(v);
        } catch {
          url = undefined;
        }
      }
      if (url === undefined) throw new AuthError(`OIDC: Die Discovery-Antwort enthält kein gültiges ${key}`);
      if (!this.http.isAllowed(url)) throw new AuthError(`OIDC: ${key} muss https sein und auf dem Host des Issuer liegen`);
      return url.toString();
    };
    const methods = b["token_endpoint_auth_methods_supported"];
    let clientAuth: ClientAuthMethod = "client_secret_basic";
    if (Array.isArray(methods)) {
      if (methods.includes("client_secret_basic")) clientAuth = "client_secret_basic";
      else if (methods.includes("client_secret_post")) clientAuth = "client_secret_post";
      else throw new AuthError("OIDC: Der Anbieter bietet weder client_secret_basic noch client_secret_post am Token-Endpunkt an");
    }
    return {
      authorizationEndpoint: endpoint("authorization_endpoint"),
      tokenEndpoint: endpoint("token_endpoint"),
      jwksUri: endpoint("jwks_uri"),
      clientAuth,
    };
  }
}
