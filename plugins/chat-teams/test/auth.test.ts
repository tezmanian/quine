import { describe, expect, it } from "vitest";
import { createKeyProvider, tokenKid, verifyBearer } from "../src/auth.js";
import { APP_ID, SERVICE_URL, fakeFetch, json, makePair, signToken } from "./helpers.js";

const NOW = 1_800_000_000;
const pair = makePair();
const other = makePair("k1"); // gleiche kid, anderer Schlüssel
const keys = new Map([[pair.kid, pair.jwk]]);
const check = (auth: string | undefined, over: Partial<Parameters<typeof verifyBearer>[1]> = {}) => verifyBearer(auth, { keys, appId: APP_ID, serviceUrl: SERVICE_URL, now: NOW, channelId: "msteams", ...over });

describe("verifyBearer (fail closed)", () => {
  it("gültiges Token", () => {
    expect(check(signToken(pair))).toEqual({ ok: true });
    expect(check(signToken(pair, { serviceurl: "https://SMBA.trafficmanager.net/emea" }))).toEqual({ ok: true });
  });

  it("lehnt ab: falsche Audience, Issuer, abgelaufen, noch nicht gültig, falscher serviceurl, fehlender serviceurl", () => {
    expect(check(signToken(pair, { aud: "anders" })).ok).toBe(false);
    expect(check(signToken(pair, { iss: "https://sts.windows.net/x/" })).ok).toBe(false);
    expect(check(signToken(pair, { exp: NOW - 1000 })).ok).toBe(false);
    expect(check(signToken(pair, { exp: undefined })).ok).toBe(false);
    expect(check(signToken(pair, { nbf: NOW + 1000 })).ok).toBe(false);
    expect(check(signToken(pair, { serviceurl: "https://evil.example/" })).ok).toBe(false);
    expect(check(signToken(pair, { serviceurl: undefined })).ok).toBe(false);
    expect(check(signToken(pair), { serviceUrl: "https://evil.example/" }).ok).toBe(false);
    expect(check(signToken(pair), { serviceUrl: undefined }).ok).toBe(false);
  });

  it("lehnt ab: Schlüssel ohne passende Endorsements", () => {
    for (const e of [null, [], ["webchat"]]) {
      const p = makePair("k1", e);
      const r = check(signToken(p), { keys: new Map([[p.kid, p.jwk]]) });
      expect(r.ok).toBe(false);
    }
    expect(check(signToken(pair), { channelId: "webchat" }).ok).toBe(false);
  });

  it("lehnt ab: falsche Signatur, unbekannte kid, alg=none, alg=HS256, Müll, leere App-ID", () => {
    expect(check(signToken(other)).ok).toBe(false);
    expect(check(signToken(pair, {}, { kid: "unbekannt" })).ok).toBe(false);
    expect(check(signToken(pair, {}, { alg: "none" })).ok).toBe(false);
    expect(check(signToken(pair, {}, { alg: "HS256" })).ok).toBe(false);
    const parts = signToken(pair).split(".");
    expect(check(`${parts[0]}.${parts[1]}.`).ok).toBe(false);
    expect(check(undefined).ok).toBe(false);
    expect(check("Bearer x.y.z").ok).toBe(false);
    expect(check("Basic abc").ok).toBe(false);
    expect(check(signToken(pair), { appId: "" }).ok).toBe(false);
  });

  it("Nutzdaten verändert → Signatur ungültig", () => {
    const [h, , s] = signToken(pair).split(".");
    const p = Buffer.from(JSON.stringify({ iss: "https://api.botframework.com", aud: APP_ID, exp: NOW + 99999, serviceurl: SERVICE_URL })).toString("base64url");
    expect(check(`${h}.${p}.${s}`).ok).toBe(false);
  });

  it("tokenKid", () => {
    expect(tokenKid(signToken(pair))).toBe("k1");
    expect(tokenKid("müll")).toBeUndefined();
  });
});

describe("createKeyProvider", () => {
  const meta = (uri: string) => json({ jwks_uri: uri });
  it("lädt, merkt sich und lädt bei unbekannter kid höchstens im Mindestabstand neu", async () => {
    let t = 0;
    const f = fakeFetch((url) => (url.includes("openidconfiguration") ? meta("https://login.botframework.com/v1/.well-known/keys") : json({ keys: [pair.jwk] })));
    const provider = createKeyProvider({ fetch: f.fetch, now: () => t, minIntervalMs: 1000 });
    expect((await provider("k1")).has("k1")).toBe(true);
    expect(f.calls).toHaveLength(2);
    await provider("k1");
    expect(f.calls).toHaveLength(2);
    await provider("neu");
    expect(f.calls).toHaveLength(2); // zu früh
    t = 5000;
    await provider("neu");
    expect(f.calls).toHaveLength(4);
  });

  it("lehnt jwks_uri auf fremdem Host oder ohne https ab", async () => {
    for (const uri of ["https://evil.example/keys", "http://login.botframework.com/keys"]) {
      const f = fakeFetch(() => meta(uri));
      await expect(createKeyProvider({ fetch: f.fetch })("k1")).rejects.toThrow(/jwks_uri/);
      expect(f.calls).toHaveLength(1);
    }
  });
});
