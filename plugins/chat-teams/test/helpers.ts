import { generateKeyPairSync, createSign, type KeyObject, type JsonWebKey } from "node:crypto";
import type { Logger } from "@quine/plugin-sdk";
import type { TeamsActivity } from "../src/activity.js";

export const APP_ID = "11111111-2222-3333-4444-555555555555";
export const TENANT = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
export const USER = "99999999-8888-7777-6666-555555555555";
export const SERVICE_URL = "https://smba.trafficmanager.net/emea/";

/** Zugangsdaten nur zur Laufzeit zusammensetzen: kein Token-Muster im Quelltext */
export const password = (): string => ["pw", "Example", "Value", "0123456789"].join("~");
export const accessToken = (): string => ["eyJ", "access", "token", "value"].join(".");

export interface Pair {
  kid: string;
  privateKey: KeyObject;
  jwk: JsonWebKey;
}

export function makePair(kid = "k1", endorsements: string[] | null = ["msteams"]): Pair {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  return { kid, privateKey, jwk: { ...publicKey.export({ format: "jwk" }), kid, ...(endorsements === null ? {} : { endorsements }) } as JsonWebKey };
}

const enc = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url");

export function signToken(pair: Pair, claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, now = 1_800_000_000): string {
  const h = enc({ alg: "RS256", typ: "JWT", kid: pair.kid, ...header });
  const p = enc({ iss: "https://api.botframework.com", aud: APP_ID, exp: now + 3600, nbf: now - 60, serviceurl: SERVICE_URL, ...claims });
  const sig = createSign("RSA-SHA256").update(`${h}.${p}`).sign(pair.privateKey).toString("base64url");
  return `Bearer ${h}.${p}.${sig}`;
}

export const activity = (over: Partial<TeamsActivity> = {}): TeamsActivity => ({
  type: "message",
  channelId: "msteams",
  id: "1700000000001",
  text: "<at>Quine</at> Baue X",
  timestamp: "2026-12-15T10:00:00.000Z",
  serviceUrl: SERVICE_URL,
  from: { id: "29:abc", name: "Bob", aadObjectId: USER },
  recipient: { id: "28:bot", name: "Quine" },
  conversation: { id: "19:abc@thread.tacv2;messageid=1700000000000", conversationType: "channel", tenantId: TENANT },
  entities: [{ type: "mention", text: "<at>Quine</at>", mentioned: { id: "28:bot" } }],
  ...over,
});

export const silentLog = (): Logger & { lines: string[] } => {
  const lines: string[] = [];
  const add = (level: string) => (msg: string, data?: unknown): void => void lines.push(`${level} ${msg}${data === undefined ? "" : ` ${JSON.stringify(data)}`}`);
  return { debug: add("debug"), info: add("info"), warn: add("warn"), error: add("error"), lines };
};

export interface Call {
  url: string;
  init: RequestInit | undefined;
}

/** `fetch`-Ersatz: hält Aufrufe fest und antwortet aus `responder` */
export function fakeFetch(responder: (url: string, init?: RequestInit) => Response | Error): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, init });
      const r = responder(url, init);
      if (r instanceof Error) throw r;
      return r.clone();
    }) as typeof fetch,
  };
}

export const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
