import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthProvider, AuthStartResult, ExternalIdentity, Logger } from "@quine/plugin-sdk";
import { parseConfig, validateIssuer, type OidcConfig } from "./config.js";
import { Discovery, type DiscoveryDocument } from "./discovery.js";
import { AuthError } from "./errors.js";
import { OidcHttp, type HttpOptions } from "./http.js";
import { verifyIdToken, type Claims } from "./id-token.js";
import { JwksCache } from "./jwks.js";
import { challengeFor, deriveNonce, deriveVerifier } from "./pkce.js";

export const CLIENT_ID_SECRET = "OIDC_CLIENT_ID";
export const CLIENT_SECRET_SECRET = "OIDC_CLIENT_SECRET";

const MAX_CODE_LENGTH = 2048;
const MAX_GROUPS = 500;

export interface OidcAuthDeps {
  secrets: (name: string) => Promise<string | undefined>;
  config?: Record<string, unknown>;
  log: Logger;
  /** Tests */
  now?: () => number;
  http?: Pick<HttpOptions, "timeoutMs" | "maxBytes" | "fetchImpl">;
}

/** Ersetzt jeden der Werte (Token, Code, Secret, Verifier) in einem Text durch `***`. */
export function scrub(text: string, values: (string | undefined)[]): string {
  let out = text;
  for (const v of values) if (v !== undefined && v !== "") out = out.split(v).join("***");
  return out;
}

function firstLine(text: string): string {
  return (text.split("\n")[0] ?? "").slice(0, 200);
}

function equalConstantTime(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function safeText(text: string): string {
  return firstLine(text).replace(/[^\w .:-]/g, "").slice(0, 80);
}

/** Wert eines Claims als nicht leerer Text, sonst `undefined`. */
function textClaim(claims: Claims, name: string): string | undefined {
  const v = claims[name];
  return typeof v === "string" && v !== "" ? v : undefined;
}

/** Gruppen: Array von Strings; ein einzelner String wird zu einem Eintrag; fehlt der Claim, gibt es keine. */
export function groupsOf(value: unknown): string[] {
  if (typeof value === "string") return value === "" ? [] : [value];
  if (!Array.isArray(value)) return [];
  return value.filter((g): g is string => typeof g === "string" && g !== "").slice(0, MAX_GROUPS);
}

/**
 * Anmeldung über OIDC (Authorization Code mit PKCE und nonce, Entscheidung 0044). Speichert nichts: Verifier und nonce
 * werden aus `state` und Client-Secret abgeleitet; alle Tokens leben nur in lokalen Variablen von `complete`.
 */
export class OidcAuthProvider implements AuthProvider {
  readonly id = "oidc";
  /** Die Login-Seite setzt daraus „Mit OIDC anmelden“ zusammen (Text `auth.signInWith`), deshalb nur der Name. */
  readonly displayName = "OIDC";
  readonly kind = "redirect" as const;

  private readonly cfg: OidcConfig;
  private readonly now: () => number;
  private runtime: { http: OidcHttp; discovery: Discovery; jwks: JwksCache } | undefined;

  constructor(private readonly deps: OidcAuthDeps) {
    this.cfg = parseConfig(deps.config);
    this.now = deps.now ?? Date.now;
  }

  private parts(): { http: OidcHttp; discovery: Discovery; jwks: JwksCache } {
    if (this.cfg.issuer === "") throw new AuthError("OIDC-Anmeldung nicht eingerichtet: Der Issuer fehlt (Einstellung auth.oidc.issuer)");
    const invalid = validateIssuer(this.cfg.issuer);
    if (invalid !== null) throw new AuthError(`OIDC-Anmeldung nicht eingerichtet: Der Issuer ist ungültig (${invalid})`);
    if (this.runtime) return this.runtime;
    const http = new OidcHttp({ issuer: this.cfg.issuer, caFile: this.cfg.caFile, ...this.deps.http });
    const discovery = new Discovery(http, this.cfg.issuer, this.now);
    const jwks = new JwksCache(http, async () => (await discovery.get()).jwksUri, this.now);
    this.runtime = { http, discovery, jwks };
    return this.runtime;
  }

  private async secret(name: string): Promise<string> {
    const v = await this.deps.secrets(name);
    if (v === undefined || v === "") throw new AuthError(`OIDC-Anmeldung nicht eingerichtet: Secret ${name} fehlt`);
    return v;
  }

  /** Baut nur die URL; braucht dafür die Discovery (zwischengespeichert), speichert sonst nichts. */
  async start(opts: { callbackUrl: string }): Promise<AuthStartResult> {
    const { discovery } = this.parts();
    const clientId = await this.secret(CLIENT_ID_SECRET);
    const clientSecret = await this.secret(CLIENT_SECRET_SECRET);
    const doc = await discovery.get();
    const state = randomBytes(32).toString("base64url");
    const scope = ["openid", "profile", "email", ...(this.cfg.groupsScope !== "" ? [this.cfg.groupsScope] : [])].join(" ");
    const url = new URL(doc.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", opts.callbackUrl);
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", deriveNonce(clientSecret, state));
    url.searchParams.set("code_challenge", challengeFor(deriveVerifier(clientSecret, state)));
    url.searchParams.set("code_challenge_method", "S256");
    return { kind: "redirect", url: url.toString(), state };
  }

  async complete(input: Record<string, string>, opts: { callbackUrl: string; expectedState?: string }): Promise<ExternalIdentity> {
    const expected = opts.expectedState;
    const given = input["state"];
    if (expected === undefined || expected === "" || given === undefined || !equalConstantTime(given, expected)) {
      throw new AuthError("Ungültiger oder abgelaufener Anmeldevorgang (state). Bitte die Anmeldung neu starten.");
    }
    if (input["error"] !== undefined && input["error"] !== "") {
      throw new AuthError(
        input["error"] === "access_denied"
          ? "Die Anmeldung beim OIDC-Anbieter wurde abgebrochen oder abgelehnt."
          : `Der OIDC-Anbieter hat die Anmeldung abgelehnt (${safeText(input["error"])}).`,
      );
    }
    const code = input["code"];
    if (code === undefined || code === "" || code.length > MAX_CODE_LENGTH) throw new AuthError("Der Rückruf des OIDC-Anbieters enthält keinen gültigen Code.");
    const { http, discovery, jwks } = this.parts();
    const clientId = await this.secret(CLIENT_ID_SECRET);
    const clientSecret = await this.secret(CLIENT_SECRET_SECRET);
    const verifier = deriveVerifier(clientSecret, expected);
    const nonce = deriveNonce(clientSecret, expected);
    const sensitive: (string | undefined)[] = [code, clientSecret, verifier, nonce, Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")];
    try {
      const doc = await discovery.get();
      const idToken = await this.exchange(http, doc, { clientId, clientSecret, code, callbackUrl: opts.callbackUrl, verifier });
      sensitive.push(idToken);
      const claims = await verifyIdToken(idToken, jwks, { issuer: this.cfg.issuer, clientId, nonce, now: this.now });
      return this.identityOf(claims);
    } catch (e) {
      if (e instanceof AuthError) throw new AuthError(scrub(e.message, sensitive));
      throw new AuthError(`OIDC: Anmeldung nicht möglich (${scrub(firstLine(e instanceof Error ? e.message : String(e)), sensitive)})`);
    }
  }

  private identityOf(claims: Claims): ExternalIdentity {
    const subject = claims["sub"] as string;
    const identity: ExternalIdentity = { provider: this.id, subject };
    // Kein Rückfall auf die E-Mail: ungeprüft und sonst eine Umgehung von allowedUsers/Bootstrap (Entscheidung 0044, Abschnitt 3).
    identity.login = textClaim(claims, this.cfg.usernameClaim) ?? subject;
    const name = textClaim(claims, "name");
    if (name !== undefined) identity.name = name;
    const email = textClaim(claims, "email");
    if (email !== undefined) identity.email = email;
    const picture = textClaim(claims, "picture");
    if (picture !== undefined && /^https:\/\//i.test(picture)) identity.avatarUrl = picture;
    identity.groups = groupsOf(claims[this.cfg.groupsClaim]);
    return identity;
  }

  private async exchange(
    http: OidcHttp,
    doc: DiscoveryDocument,
    p: { clientId: string; clientSecret: string; code: string; callbackUrl: string; verifier: string },
  ): Promise<string> {
    const form = new URLSearchParams({ grant_type: "authorization_code", code: p.code, redirect_uri: p.callbackUrl, code_verifier: p.verifier });
    const headers: Record<string, string> = { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" };
    if (doc.clientAuth === "client_secret_basic") {
      headers["Authorization"] = `Basic ${Buffer.from(`${encodeURIComponent(p.clientId)}:${encodeURIComponent(p.clientSecret)}`).toString("base64")}`;
    } else {
      form.set("client_id", p.clientId);
      form.set("client_secret", p.clientSecret);
    }
    const res = await http.request(doc.tokenEndpoint, { method: "POST", headers, body: form.toString() }, "Code-Austausch");
    let body: unknown;
    try {
      body = JSON.parse(res.text);
    } catch {
      body = undefined;
    }
    const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
    if (res.status < 200 || res.status >= 300) {
      const err = typeof b?.["error"] === "string" ? safeText(b["error"]) : "";
      if (err === "invalid_grant") throw new AuthError("OIDC: Der Code des Anbieters ist ungültig oder abgelaufen. Bitte die Anmeldung neu starten.");
      if (err === "invalid_client" || err === "unauthorized_client") {
        throw new AuthError("OIDC: Der Anbieter lehnt die Zugangsdaten ab (OIDC_CLIENT_ID/OIDC_CLIENT_SECRET und Client-Typ „vertraulich“ prüfen).");
      }
      throw new AuthError(`OIDC: Code-Austausch fehlgeschlagen (HTTP ${res.status}${err !== "" ? `, ${err}` : ""})`);
    }
    const idToken = b?.["id_token"];
    if (typeof idToken !== "string" || idToken === "") throw new AuthError("OIDC: Der Anbieter lieferte kein ID-Token (Scope openid und Client-Einstellungen prüfen)");
    return idToken;
  }
}
