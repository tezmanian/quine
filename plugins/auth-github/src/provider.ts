import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AuthProvider, AuthStartResult, ExternalIdentity, Logger } from "@quine/plugin-sdk";
import { AuthError } from "./errors.js";
import { challengeFor, deriveVerifier } from "./pkce.js";

export const CLIENT_ID_SECRET = "GITHUB_OAUTH_CLIENT_ID";
export const CLIENT_SECRET_SECRET = "GITHUB_OAUTH_CLIENT_SECRET";

const AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
const TOKEN_URL = "https://github.com/login/oauth/access_token";
const API = "https://api.github.com";
const TIMEOUT_MS = 15_000;
const MAX_ORG_PAGES = 10;
const MAX_CODE_LENGTH = 512;

export interface GithubAuthDeps {
  secrets: (name: string) => Promise<string | undefined>;
  config?: Record<string, unknown>;
  log: Logger;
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

const TOKEN_ERRORS: Record<string, string> = {
  bad_verification_code: "Der Code von GitHub ist ungültig oder abgelaufen. Bitte die Anmeldung neu starten.",
  redirect_uri_mismatch: "Die Rückruf-Adresse stimmt nicht mit der OAuth App überein (Authorization callback URL prüfen).",
  incorrect_client_credentials: "GitHub lehnt die Zugangsdaten der OAuth App ab (GITHUB_OAUTH_CLIENT_ID/GITHUB_OAUTH_CLIENT_SECRET prüfen).",
  unauthorized_client: "GitHub lehnt die Zugangsdaten der OAuth App ab (GITHUB_OAUTH_CLIENT_ID/GITHUB_OAUTH_CLIENT_SECRET prüfen).",
  invalid_grant: "Der Code von GitHub ist ungültig oder abgelaufen. Bitte die Anmeldung neu starten.",
};

function allowedGroupsOf(config: Record<string, unknown> | undefined): string[] {
  const g = config?.["allowedGroups"];
  return Array.isArray(g) ? g.filter((x): x is string => typeof x === "string" && x !== "") : [];
}

/** Anmeldung mit GitHub (OAuth App, Web-Flow mit `state` und PKCE). Speichert nichts; das GitHub-Token lebt nur in lokalen Variablen von `complete`. */
export class GithubAuthProvider implements AuthProvider {
  readonly id = "github";
  readonly displayName = "Mit GitHub anmelden";

  constructor(private readonly deps: GithubAuthDeps) {}

  private async secret(name: string): Promise<string> {
    const v = await this.deps.secrets(name);
    if (v === undefined || v === "") throw new AuthError(`GitHub-Anmeldung nicht eingerichtet: Secret ${name} fehlt`);
    return v;
  }

  /** Nur Berechnung: keine Netzaufrufe, nichts gespeichert, keine Logs (der Server ruft `start` auch zum Auflisten der Anbieter). */
  async start(opts: { callbackUrl: string }): Promise<AuthStartResult> {
    const clientId = await this.secret(CLIENT_ID_SECRET);
    const clientSecret = await this.secret(CLIENT_SECRET_SECRET);
    const state = randomBytes(32).toString("base64url");
    const scope = allowedGroupsOf(this.deps.config).length > 0 ? "read:user read:org" : "read:user";
    const url = new URL(AUTHORIZE_URL);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", opts.callbackUrl);
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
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
          ? "Die Anmeldung bei GitHub wurde abgebrochen oder abgelehnt."
          : `GitHub hat die Anmeldung abgelehnt (${firstLine(input["error"]).replace(/[^\w .:-]/g, "")}).`,
      );
    }
    const code = input["code"];
    if (code === undefined || code === "" || code.length > MAX_CODE_LENGTH) {
      throw new AuthError("Der Rückruf von GitHub enthält keinen gültigen Code.");
    }
    const clientId = await this.secret(CLIENT_ID_SECRET);
    const clientSecret = await this.secret(CLIENT_SECRET_SECRET);
    const verifier = deriveVerifier(clientSecret, expected);
    const sensitive: (string | undefined)[] = [code, clientSecret, verifier];

    try {
      const accessToken = await this.exchange({ clientId, clientSecret, code, callbackUrl: opts.callbackUrl, verifier }, sensitive);
      sensitive.push(accessToken);
      const user = await this.fetchUser(accessToken, sensitive);
      const identity: ExternalIdentity = { provider: this.id, subject: user.subject };
      if (user.login !== undefined) identity.login = user.login;
      if (user.name !== undefined) identity.name = user.name;
      if (user.email !== undefined) identity.email = user.email;
      if (user.avatarUrl !== undefined) identity.avatarUrl = user.avatarUrl;
      if (allowedGroupsOf(this.deps.config).length > 0) identity.groups = await this.fetchOrgs(accessToken, sensitive);
      return identity;
    } catch (e) {
      if (e instanceof AuthError) throw e;
      throw new AuthError(`GitHub: Anmeldung nicht möglich (${scrub(firstLine(e instanceof Error ? e.message : String(e)), sensitive)})`);
    }
  }

  private async call(url: string, init: RequestInit, sensitive: (string | undefined)[], what: string): Promise<Response> {
    let res: Response;
    try {
      res = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new AuthError(`GitHub: ${what} nicht möglich, ${new URL(url).host} ist nicht erreichbar (${scrub(firstLine(e instanceof Error ? e.message : String(e)), sensitive)})`);
    }
    if (res.status >= 300 && res.status < 400) throw new AuthError(`GitHub: ${what} fehlgeschlagen (unerwartete Weiterleitung, HTTP ${res.status})`);
    if (res.status === 401) throw new AuthError(`GitHub: ${what} fehlgeschlagen (HTTP 401): Zugriff nicht erlaubt`);
    if (res.status === 403) throw new AuthError(`GitHub: ${what} fehlgeschlagen (HTTP 403): Zugriff verweigert, möglicherweise Ratenbegrenzung oder Einschränkung der OAuth App`);
    if (res.status === 429) throw new AuthError(`GitHub: ${what} fehlgeschlagen (HTTP 429): zu viele Anfragen, bitte später erneut versuchen`);
    if (res.status >= 500) throw new AuthError(`GitHub: ${what} fehlgeschlagen (HTTP ${res.status}): GitHub ist gerade gestört`);
    if (!res.ok) throw new AuthError(`GitHub: ${what} fehlgeschlagen (HTTP ${res.status})`);
    return res;
  }

  private async json(res: Response, what: string): Promise<unknown> {
    try {
      return await res.json();
    } catch {
      throw new AuthError(`GitHub: ${what} lieferte keine gültige Antwort (kein JSON)`);
    }
  }

  private async exchange(p: { clientId: string; clientSecret: string; code: string; callbackUrl: string; verifier: string }, sensitive: (string | undefined)[]): Promise<string> {
    const res = await this.call(
      TOKEN_URL,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ client_id: p.clientId, client_secret: p.clientSecret, code: p.code, redirect_uri: p.callbackUrl, code_verifier: p.verifier }),
      },
      sensitive,
      "Code-Austausch",
    );
    const body = await this.json(res, "Code-Austausch");
    if (typeof body !== "object" || body === null) throw new AuthError("GitHub: Code-Austausch lieferte keine gültige Antwort");
    const b = body as Record<string, unknown>;
    if (typeof b["error"] === "string") {
      throw new AuthError(`GitHub: ${TOKEN_ERRORS[b["error"]] ?? `Code-Austausch abgelehnt (${b["error"].replace(/[^\w.-]/g, "").slice(0, 60)})`}`);
    }
    if (typeof b["access_token"] !== "string" || b["access_token"] === "") throw new AuthError("GitHub: Code-Austausch lieferte kein Access-Token");
    return b["access_token"];
  }

  private headers(token: string): Record<string, string> {
    return { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "quine-auth-github" };
  }

  private async fetchUser(token: string, sensitive: (string | undefined)[]) {
    const res = await this.call(`${API}/user`, { headers: this.headers(token) }, sensitive, "Benutzer lesen");
    const u = (await this.json(res, "Benutzer lesen")) as Record<string, unknown> | null;
    const id = u?.["id"];
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) throw new AuthError("GitHub: Antwort enthält keine gültige Benutzer-ID");
    const str = (k: string) => (typeof u?.[k] === "string" && u[k] !== "" ? (u[k] as string) : undefined);
    return { subject: String(id), login: str("login"), name: str("name"), email: str("email"), avatarUrl: str("avatar_url") };
  }

  private async fetchOrgs(token: string, sensitive: (string | undefined)[]): Promise<string[]> {
    const groups: string[] = [];
    for (let page = 1; page <= MAX_ORG_PAGES; page++) {
      const res = await this.call(`${API}/user/orgs?per_page=100&page=${page}`, { headers: this.headers(token) }, sensitive, "Organisationen lesen");
      const list = await this.json(res, "Organisationen lesen");
      if (!Array.isArray(list)) throw new AuthError("GitHub: Organisationen lesen lieferte keine gültige Antwort");
      for (const o of list) {
        const login = (o as { login?: unknown } | null)?.login;
        if (typeof login === "string" && login !== "") groups.push(login);
      }
      if (list.length < 100) break;
    }
    return groups;
  }
}
