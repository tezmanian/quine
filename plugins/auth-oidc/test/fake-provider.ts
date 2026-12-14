import { createHmac, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { deriveNonce } from "../src/pkce.js";

/** Nachgebildeter OIDC-Anbieter auf Loopback (http). Schlüssel, Secrets und Tokens entstehen erst zur Laufzeit. */
export interface FakeKey {
  kid: string;
  alg: "RS256" | "ES256";
  privateKey: KeyObject;
  publicKey: KeyObject;
}

export function makeKey(alg: "RS256" | "ES256", kid = `k-${randomBytes(4).toString("hex")}`): FakeKey {
  const pair = alg === "RS256" ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ec", { namedCurve: "P-256" });
  return { kid, alg, privateKey: pair.privateKey, publicKey: pair.publicKey };
}

let shared: FakeKey[] | undefined;
/** Schlüsselerzeugung ist langsam: Das Standardpaar wird einmal je Testdatei erzeugt. */
function sharedKeys(): FakeKey[] {
  shared ??= [makeKey("RS256"), makeKey("ES256")];
  return shared;
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");

export interface MintOptions {
  key?: FakeKey;
  /** Header überschreiben bzw. ergänzen */
  header?: Record<string, unknown>;
  /** Mit diesem Secret per HMAC signieren (HS256-Angriff) */
  hmacSecret?: string | Buffer;
  /** Signatur weglassen (alg none) */
  unsigned?: boolean;
}

/** Setzt ein JWT zur Laufzeit zusammen. */
export function mint(claims: Record<string, unknown>, opts: MintOptions & { key: FakeKey }): string {
  const key = opts.key;
  const header: Record<string, unknown> = { alg: key.alg, typ: "JWT", kid: key.kid, ...opts.header };
  const signingInput = `${b64(header)}.${b64(claims)}`;
  let sig: string;
  if (opts.unsigned) sig = "";
  else if (opts.hmacSecret !== undefined) sig = createHmac("sha256", opts.hmacSecret).update(signingInput).digest("base64url");
  else if (key.alg === "ES256") sig = createSign("sha256").update(signingInput).sign({ key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
  else sig = createSign("sha256").update(signingInput).sign(key.privateKey).toString("base64url");
  return `${signingInput}.${sig}`;
}

export interface TokenRequest {
  headers: IncomingMessage["headers"];
  form: URLSearchParams;
}

export class FakeProvider {
  server!: Server;
  port = 0;
  keys: FakeKey[] = [...sharedKeys()];
  clientId = `cid-${randomBytes(4).toString("hex")}`;
  clientSecret = `sec-${randomBytes(12).toString("hex")}`;
  /** Pfad des Issuer */
  path = "/realms/test";
  /** Überschreibungen der Discovery-Felder (undefined = Feld weglassen) */
  discoveryOverride: Record<string, unknown> = {};
  authMethods: string[] | undefined;
  /** Antwort des Token-Endpunkts: Funktion bekommt die Anfrage */
  tokenHandler: (req: TokenRequest, res: ServerResponse) => void = (_r, res) => {
    res.writeHead(500).end();
  };
  /** Zusätzliche Pfade (Weiterleitung, große Antwort, langsam …) */
  extra = new Map<string, (req: IncomingMessage, res: ServerResponse) => void>();
  hits: Record<string, number> = {};
  tokenRequests: TokenRequest[] = [];

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }
  get issuer(): string {
    return `${this.origin}${this.path}`;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", this.origin);
      this.hits[url.pathname] = (this.hits[url.pathname] ?? 0) + 1;
      const extra = this.extra.get(url.pathname);
      if (extra) return extra(req, res);
      if (url.pathname === `${this.path}/.well-known/openid-configuration`) {
        const doc: Record<string, unknown> = {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          ...(this.authMethods ? { token_endpoint_auth_methods_supported: this.authMethods } : {}),
          ...this.discoveryOverride,
        };
        for (const k of Object.keys(doc)) if (doc[k] === undefined) delete doc[k];
        return json(res, doc);
      }
      if (url.pathname === `${this.path}/jwks`) {
        return json(res, { keys: this.keys.map((k) => ({ ...k.publicKey.export({ format: "jwk" }), kid: k.kid, use: "sig", alg: k.alg })) });
      }
      if (url.pathname === `${this.path}/token` && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const tr = { headers: req.headers, form: new URLSearchParams(Buffer.concat(chunks).toString("utf8")) };
          this.tokenRequests.push(tr);
          this.tokenHandler(tr, res);
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** Claims eines gültigen Tokens für `state` (nonce wie vom Plugin berechnet). */
  claims(state: string, extra: Record<string, unknown> = {}, nowS = Math.floor(Date.now() / 1000)): Record<string, unknown> {
    return {
      iss: this.issuer,
      aud: this.clientId,
      sub: "user-1",
      iat: nowS,
      exp: nowS + 300,
      nonce: deriveNonce(this.clientSecret, state),
      preferred_username: "alice",
      ...extra,
    };
  }

  /** Token-Endpunkt liefert dieses ID-Token. */
  answerWith(idToken: string | undefined): void {
    this.tokenHandler = (_r, res) => json(res, { access_token: "at-ignored", token_type: "Bearer", ...(idToken === undefined ? {} : { id_token: idToken }) });
  }
}

export function json(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}
