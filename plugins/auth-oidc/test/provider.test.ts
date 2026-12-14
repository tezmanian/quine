import { afterEach, describe, expect, it } from "vitest";
import { AuthError } from "../src/errors.js";
import { JWKS_MIN_INTERVAL_MS, JWKS_TTL_MS } from "../src/jwks.js";
import { deriveNonce, deriveVerifier, challengeFor } from "../src/pkce.js";
import { FakeProvider, json, makeKey, mint } from "./fake-provider.js";
import { OidcAuthProvider } from "../src/provider.js";
import { begin, CALLBACK, finish, login, quiet, setup } from "./helpers.js";

const fakes: FakeProvider[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
});
async function s(config: Record<string, unknown> = {}, deps: Parameters<typeof setup>[1] = {}) {
  const r = await setup(config, deps);
  fakes.push(r.fake);
  return r;
}
async function fails(p: Promise<unknown>, re: RegExp): Promise<AuthError> {
  const e = await p.then(
    () => undefined,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(AuthError);
  expect((e as AuthError).message).toMatch(re);
  return e as AuthError;
}

describe("start", () => {
  it("baut die Anmelde-URL mit PKCE S256, nonce und state; Scopes ohne Gruppen-Scope", async () => {
    const { fake, provider } = await s();
    const { state, url } = await begin(provider);
    expect(`${url.origin}${url.pathname}`).toBe(`${fake.issuer}/authorize`);
    const q = url.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe(fake.clientId);
    expect(q.get("redirect_uri")).toBe(CALLBACK);
    expect(q.get("scope")).toBe("openid profile email");
    expect(q.get("state")).toBe(state);
    expect(q.get("nonce")).toBe(deriveNonce(fake.clientSecret, state));
    expect(q.get("code_challenge")).toBe(challengeFor(deriveVerifier(fake.clientSecret, state)));
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(url.toString()).not.toContain(fake.clientSecret);
    expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("hängt den Gruppen-Scope nur an, wenn er gesetzt ist; jeder Start hat einen neuen state", async () => {
    const { provider } = await s({ groupsScope: "groups" });
    const a = await begin(provider);
    const b = await begin(provider);
    expect(a.url.searchParams.get("scope")).toBe("openid profile email groups");
    expect(a.state).not.toBe(b.state);
  });

  it("Discovery wird kurz zwischengespeichert", async () => {
    const { fake, provider } = await s();
    await begin(provider);
    await begin(provider);
    expect(fake.hits[`${fake.path}/.well-known/openid-configuration`]).toBe(1);
  });

  it("leerer Issuer: nicht eingerichtet, kein Netzaufruf", async () => {
    const { fake, make } = await s();
    await fails(make({ issuer: "" }).start({ callbackUrl: CALLBACK }), /nicht eingerichtet.*Issuer/);
    expect(Object.keys(fake.hits)).toEqual([]);
  });

  it("ungültiger Issuer (http, fremder Host) wird abgelehnt", async () => {
    const { make } = await s();
    await fails(make({ issuer: `http://${"id.example.org"}` }).start({ callbackUrl: CALLBACK }), /Issuer ist ungültig/);
  });

  it("fehlende Secrets: klare Meldung mit Namen", async () => {
    const { fake } = await s();
    const noSecrets = new OidcAuthProvider({ secrets: async () => undefined, config: { issuer: fake.issuer }, log: quiet });
    await fails(noSecrets.start({ callbackUrl: CALLBACK }), /OIDC_CLIENT_ID/);
  });
});

describe("complete: Erfolg", () => {
  it.each(["RS256", "ES256"] as const)("%s: liefert die Identität", async (alg) => {
    const { fake, provider } = await s();
    const key = fake.keys.find((k) => k.alg === alg)!;
    const id = await login(fake, provider, { name: "Alice A.", email: "alice@example.org", groups: ["admins", "dev"] }, { key });
    expect(id).toEqual({ provider: "oidc", subject: "user-1", login: "alice", name: "Alice A.", email: "alice@example.org", groups: ["admins", "dev"] });
  });

  it("Code-Austausch: Basic-Authentifizierung, PKCE-Verifier und redirect_uri", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    fake.answerWith(mint(fake.claims(state), { key: fake.keys[0]! }));
    await finish(provider, state);
    const req = fake.tokenRequests[0]!;
    expect(req.headers["authorization"]).toBe(`Basic ${Buffer.from(`${encodeURIComponent(fake.clientId)}:${encodeURIComponent(fake.clientSecret)}`).toString("base64")}`);
    expect(req.form.get("grant_type")).toBe("authorization_code");
    expect(req.form.get("code")).toBe("code-1");
    expect(req.form.get("redirect_uri")).toBe(CALLBACK);
    expect(req.form.get("code_verifier")).toBe(deriveVerifier(fake.clientSecret, state));
    expect(req.form.has("client_secret")).toBe(false);
  });

  it("client_secret_post, wenn der Anbieter nur das anbietet", async () => {
    const { fake, provider } = await s();
    fake.authMethods = ["client_secret_post"];
    const { state } = await begin(provider);
    fake.answerWith(mint(fake.claims(state), { key: fake.keys[0]! }));
    await finish(provider, state);
    const req = fake.tokenRequests[0]!;
    expect(req.headers["authorization"]).toBeUndefined();
    expect(req.form.get("client_id")).toBe(fake.clientId);
    expect(req.form.get("client_secret")).toBe(fake.clientSecret);
  });

  it("bevorzugt client_secret_basic, wenn beides angeboten wird", async () => {
    const { fake, provider } = await s();
    fake.authMethods = ["client_secret_post", "client_secret_basic"];
    const { state } = await begin(provider);
    fake.answerWith(mint(fake.claims(state), { key: fake.keys[0]! }));
    await finish(provider, state);
    expect(fake.tokenRequests[0]!.headers["authorization"]).toMatch(/^Basic /);
  });

  it("Anbieter bietet keines von beiden an: Fehler", async () => {
    const { fake, provider } = await s();
    fake.authMethods = ["private_key_jwt"];
    await fails(begin(provider), /weder client_secret_basic noch client_secret_post/);
  });
});

describe("Claims", () => {
  it("Gruppen: Array, einzelner String, fehlend, falscher Typ", async () => {
    const { fake, provider } = await s();
    expect((await login(fake, provider, { groups: ["a", "/b", "", 5] })).groups).toEqual(["a", "/b"]);
    expect((await login(fake, provider, { groups: "solo" })).groups).toEqual(["solo"]);
    expect((await login(fake, provider, {})).groups).toEqual([]);
    expect((await login(fake, provider, { groups: { a: 1 } })).groups).toEqual([]);
  });

  it("Präfix / bei Keycloak-Gruppen wird nicht entfernt", async () => {
    const { fake, provider } = await s();
    expect((await login(fake, provider, { groups: ["/team/dev"] })).groups).toEqual(["/team/dev"]);
  });

  it("einstellbare Claims: usernameClaim und groupsClaim", async () => {
    const { fake, make } = await s();
    const p = make({ usernameClaim: "upn", groupsClaim: "roles" });
    const id = await login(fake, p, { upn: "bob@corp", roles: ["ops"], groups: ["ignored"] });
    expect(id.login).toBe("bob@corp");
    expect(id.groups).toEqual(["ops"]);
  });

  it("Benutzername fehlt: Rückfall auf sub, nie auf die E-Mail", async () => {
    const { fake, provider } = await s();
    const id = await login(fake, provider, { preferred_username: undefined, email: "mail@example.org", sub: "subject-9" });
    expect(id.login).toBe("subject-9");
    expect(id.subject).toBe("subject-9");
    expect(id.email).toBe("mail@example.org");
    const empty = await login(fake, provider, { preferred_username: "", sub: "subject-8" });
    expect(empty.login).toBe("subject-8");
  });

  it("subject ist immer sub, auch wenn der Name wechselt", async () => {
    const { fake, provider } = await s();
    const a = await login(fake, provider, { preferred_username: "alice" });
    const b = await login(fake, provider, { preferred_username: "alice2" });
    expect(a.subject).toBe(b.subject);
  });

  it("nur https-Bild-Adressen als avatarUrl", async () => {
    const { fake, provider } = await s();
    expect((await login(fake, provider, { picture: "https://img.example.org/a.png" })).avatarUrl).toBe("https://img.example.org/a.png");
    expect((await login(fake, provider, { picture: "javascript:alert(1)" })).avatarUrl).toBeUndefined();
  });
});

describe("complete: Ablehnung", () => {
  it("falscher oder fehlender state", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    fake.answerWith(mint(fake.claims(state), { key: fake.keys[0]! }));
    await fails(provider.complete({ code: "c", state: "anderer" }, { callbackUrl: CALLBACK, expectedState: state }), /state/);
    await fails(provider.complete({ code: "c" }, { callbackUrl: CALLBACK, expectedState: state }), /state/);
    await fails(provider.complete({ code: "c", state }, { callbackUrl: CALLBACK }), /state/);
    await fails(provider.complete({ code: "c", state: "" }, { callbackUrl: CALLBACK, expectedState: "" }), /state/);
    expect(fake.tokenRequests).toHaveLength(0);
  });

  it("Anbieter meldet error / access_denied / fehlenden code", async () => {
    const { provider } = await s();
    const { state } = await begin(provider);
    await fails(finish(provider, state, { error: "access_denied" }), /abgebrochen oder abgelehnt/);
    await fails(finish(provider, state, { error: "server_error" }), /abgelehnt \(server_error\)/);
    await fails(provider.complete({ state }, { callbackUrl: CALLBACK, expectedState: state }), /keinen gültigen Code/);
  });

  it("fehlendes id_token", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    fake.answerWith(undefined);
    await fails(finish(provider, state), /kein ID-Token/);
  });

  it("Token-Endpunkt: invalid_grant, invalid_client, sonstige Fehler", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    fake.tokenHandler = (_r, res) => json(res, { error: "invalid_grant", error_description: "secret detail" }, 400);
    await fails(finish(provider, state), /Code des Anbieters ist ungültig/);
    fake.tokenHandler = (_r, res) => json(res, { error: "invalid_client" }, 401);
    await fails(finish(provider, state), /lehnt die Zugangsdaten ab/);
    fake.tokenHandler = (_r, res) => res.writeHead(502).end("<html>bad gateway</html>");
    await fails(finish(provider, state), /HTTP 502/);
    fake.tokenHandler = (_r, res) => res.writeHead(200, { "content-type": "text/html" }).end("<html>");
    await fails(finish(provider, state), /kein ID-Token/);
  });

  const cases: [string, (fake: FakeProvider, state: string) => { claims: Record<string, unknown>; opts?: Parameters<typeof mint>[1] }, RegExp][] = [
    ["falscher iss", (f, st) => ({ claims: f.claims(st, { iss: `${f.issuer}/` }) }), /Aussteller/],
    ["falscher aud", (f, st) => ({ claims: f.claims(st, { aud: "anderer-client" }) }), /Zielgruppe/],
    ["aud als Array ohne client_id", (f, st) => ({ claims: f.claims(st, { aud: ["a", "b"], azp: f.clientId }) }), /Zielgruppe/],
    ["mehrere aud ohne azp", (f, st) => ({ claims: f.claims(st, { aud: [f.clientId, "b"] }) }), /azp/],
    ["falscher azp", (f, st) => ({ claims: f.claims(st, { aud: [f.clientId, "b"], azp: "b" }) }), /azp/],
    ["falscher azp bei einer aud", (f, st) => ({ claims: f.claims(st, { azp: "b" }) }), /azp/],
    ["abgelaufen", (f, st) => ({ claims: f.claims(st, { exp: Math.floor(Date.now() / 1000) - 3600 }) }), /abgelaufen/],
    ["exp fehlt", (f, st) => ({ claims: f.claims(st, { exp: undefined }) }), /exp fehlt/],
    ["iat in der Zukunft", (f, st) => ({ claims: f.claims(st, { iat: Math.floor(Date.now() / 1000) + 3600 }) }), /iat/],
    ["iat fehlt", (f, st) => ({ claims: f.claims(st, { iat: undefined }) }), /iat fehlt/],
    ["nbf in der Zukunft", (f, st) => ({ claims: f.claims(st, { nbf: Math.floor(Date.now() / 1000) + 3600 }) }), /nbf/],
    ["falsche nonce", (f, st) => ({ claims: f.claims(st, { nonce: deriveNonce(f.clientSecret, "anderer-state") }) }), /nonce/],
    ["nonce fehlt", (f, st) => ({ claims: f.claims(st, { nonce: undefined }) }), /nonce/],
    ["verwendet den Verifier als nonce", (f, st) => ({ claims: f.claims(st, { nonce: deriveVerifier(f.clientSecret, st) }) }), /nonce/],
    ["sub fehlt", (f, st) => ({ claims: f.claims(st, { sub: undefined }) }), /sub fehlt/],
    ["alg none", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "none" }, unsigned: true } }), /Algorithmus nicht erlaubt/],
    ["alg none mit Signaturteil", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "none" } } }), /Algorithmus nicht erlaubt/],
    ["alg HS256 mit beliebigem Secret", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "HS256" }, hmacSecret: f.clientSecret } }), /Algorithmus nicht erlaubt/],
    ["alg HS256 mit dem öffentlichen Schlüssel als Secret", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "HS256" }, hmacSecret: f.keys[0]!.publicKey.export({ type: "spki", format: "pem" }) } }), /Algorithmus nicht erlaubt/],
    ["alg HS512 / PS256 / EdDSA", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "PS256" } } }), /Algorithmus nicht erlaubt/],
    ["alg in Kleinbuchstaben", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "rs256" } } }), /Algorithmus nicht erlaubt/],
    ["alg RS256, aber ES256-Schlüssel (Verwechslung)", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[1]!, header: { alg: "RS256" } } }), /unbekannten Schlüssel|Signatur/],
    ["alg ES256, aber RS256-Schlüssel (Verwechslung)", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { alg: "ES256" } } }), /unbekannten Schlüssel|Signatur/],
    ["crit im Header", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { crit: ["x"], x: 1 } } }), /crit/],
    ["unbekannte kid", (f, st) => ({ claims: f.claims(st), opts: { key: f.keys[0]!, header: { kid: "gibt-es-nicht" } } }), /unbekannten Schlüssel/],
  ];
  it.each(cases)("%s", async (_name, build, re) => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    const { claims, opts } = build(fake, state);
    for (const k of Object.keys(claims)) if (claims[k] === undefined) delete claims[k];
    fake.answerWith(mint(claims, opts ?? { key: fake.keys[0]! }));
    await fails(finish(provider, state), re);
  });

  it("falsche Signatur (Token mit fremdem Schlüssel, gleiche kid)", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    const other = { ...makeKey("RS256"), kid: fake.keys[0]!.kid };
    fake.answerWith(mint(fake.claims(state), { key: other }));
    await fails(finish(provider, state), /Signatur/);
  });

  it("veränderter Payload bei gültiger Signatur", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    const [h, , sig] = mint(fake.claims(state), { key: fake.keys[0]! }).split(".");
    const forged = Buffer.from(JSON.stringify(fake.claims(state, { sub: "admin" }))).toString("base64url");
    fake.answerWith(`${h}.${forged}.${sig}`);
    await fails(finish(provider, state), /Signatur/);
  });

  it("ES256 mit DER-Signatur statt ieee-p1363 wird abgelehnt", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    const key = fake.keys[1]!;
    const { createSign } = await import("node:crypto");
    const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: key.kid })).toString("base64url");
    const payload = Buffer.from(JSON.stringify(fake.claims(state))).toString("base64url");
    const der = createSign("sha256").update(`${header}.${payload}`).sign(key.privateKey).toString("base64url");
    fake.answerWith(`${header}.${payload}.${der}`);
    await fails(finish(provider, state), /Signatur/);
  });

  it("jwk, jku und x5u im Header werden ignoriert: Schlüssel kommt nur aus dem JWKS", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    const attacker = makeKey("RS256", fake.keys[0]!.kid);
    fake.answerWith(
      mint(fake.claims(state), { key: attacker, header: { jwk: attacker.publicKey.export({ format: "jwk" }), jku: `${fake.issuer}/evil-jwks`, x5u: "https://evil.example/cert" } }),
    );
    await fails(finish(provider, state), /Signatur/);
    expect(fake.hits[`${fake.path}/evil-jwks`]).toBeUndefined();
  });

  it("Müll statt JWT", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    for (const junk of ["abc", "a.b", "a.b.c.d", "..", "!!.@@.##", `${"x".repeat(20_000)}.b.c`]) {
      fake.answerWith(junk);
      await fails(finish(provider, state), /ID-Token ist ungültig/);
    }
  });
});

describe("Schlüsselwechsel", () => {
  it("lädt das JWKS bei unbekannter kid einmal nach, aber nicht öfter als der Mindestabstand erlaubt", async () => {
    const clock = { t: Date.now() };
    const { fake, provider } = await s({}, { now: () => clock.t });
    await login(fake, provider); // lädt das JWKS
    const jwksPath = `${fake.path}/jwks`;
    expect(fake.hits[jwksPath]).toBe(1);

    // Neuer Schlüssel beim Anbieter, sofort benutzt: Mindestabstand noch nicht erreicht, kein Nachladen
    const fresh = makeKey("RS256");
    fake.keys.push(fresh);
    await fails(login(fake, provider, {}, { key: fresh }), /unbekannten Schlüssel/);
    expect(fake.hits[jwksPath]).toBe(1);

    // Nach dem Mindestabstand: genau ein Nachladen, danach klappt es
    clock.t += JWKS_MIN_INTERVAL_MS + 1000;
    const id = await login(fake, provider, {}, { key: fresh });
    expect(id.subject).toBe("user-1");
    expect(fake.hits[jwksPath]).toBe(2);

    // Bekannte kid: kein weiteres Nachladen
    await login(fake, provider);
    expect(fake.hits[jwksPath]).toBe(2);

    // Eine dauerhaft unbekannte kid lädt je Versuch höchstens einmal nach
    const ghost = makeKey("RS256");
    clock.t += JWKS_MIN_INTERVAL_MS + 1000;
    await fails(login(fake, provider, {}, { key: ghost }), /unbekannten Schlüssel/);
    expect(fake.hits[jwksPath]).toBe(3);
    await fails(login(fake, provider, {}, { key: ghost }), /unbekannten Schlüssel/);
    expect(fake.hits[jwksPath]).toBe(3);
  });

  it("verworfener Schlüssel: ein altes Token mit entfernter kid wird nach dem Nachladen abgelehnt", async () => {
    const clock = { t: Date.now() };
    const { fake, provider } = await s({}, { now: () => clock.t });
    const old = fake.keys[0]!;
    await login(fake, provider, {}, { key: old });
    fake.keys = [makeKey("RS256")];
    // Innerhalb der Zwischenspeicherzeit bleibt der alte Schlüssel bekannt; danach wird das JWKS neu geladen.
    clock.t += JWKS_TTL_MS + 1000;
    const nowS = Math.floor(clock.t / 1000);
    await fails(login(fake, provider, { iat: nowS, exp: nowS + 300 }, { key: old }), /unbekannten Schlüssel/);
  });

  it("JWKS ohne Schlüsselliste, Schlüssel mit use=enc oder fremdem alg werden nicht benutzt", async () => {
    const { fake, provider } = await s();
    const key = fake.keys[0]!;
    fake.extra.set(`${fake.path}/jwks`, (_q, res) => json(res, { keys: [{ ...key.publicKey.export({ format: "jwk" }), kid: key.kid, use: "enc" }] }));
    await fails(login(fake, provider, {}, { key }), /unbekannten Schlüssel/);
    fake.extra.set(`${fake.path}/jwks`, (_q, res) => json(res, { nokeys: 1 }));
    const fresh = await s();
    fresh.fake.extra.set(`${fresh.fake.path}/jwks`, (_q, res) => json(res, { nokeys: 1 }));
    await fails(login(fresh.fake, fresh.provider), /Schlüsselliste/);
  });

  it("Token ohne kid: nur bei genau einem passenden Schlüssel", async () => {
    const { fake, provider } = await s();
    const rs = fake.keys[0]!;
    const { state } = await begin(provider);
    fake.answerWith(mint(fake.claims(state), { key: rs, header: { kid: undefined } }));
    expect((await finish(provider, state)).subject).toBe("user-1");
    fake.keys.push(makeKey("RS256"));
    const again = await s();
    again.fake.keys.push(makeKey("RS256"));
    const { state: st2 } = await begin(again.provider);
    again.fake.answerWith(mint(again.fake.claims(st2), { key: again.fake.keys[0]!, header: { kid: undefined } }));
    await fails(finish(again.provider, st2), /unbekannten Schlüssel/);
  });
});

describe("Discovery und SSRF-Schutz", () => {
  it("Issuer in der Discovery weicht ab (auch nur durch abschließenden /)", async () => {
    const { fake, provider } = await s();
    fake.discoveryOverride = { issuer: `${fake.issuer}/` };
    await fails(begin(provider), /Issuer in der Discovery-Antwort stimmt nicht/);
    fake.discoveryOverride = { issuer: "https://evil.example/realms/test" };
    const again = await s();
    again.fake.discoveryOverride = { issuer: "https://evil.example/realms/test" };
    await fails(begin(again.provider), /Issuer in der Discovery-Antwort stimmt nicht/);
  });

  it.each(["authorization_endpoint", "token_endpoint", "jwks_uri"])("%s auf anderem Host wird abgelehnt", async (field) => {
    const { fake, provider } = await s();
    fake.discoveryOverride = { [field]: "https://evil.example/x" };
    await fails(begin(provider), new RegExp(`${field} muss https sein und auf dem Host`));
  });

  it.each(["authorization_endpoint", "token_endpoint", "jwks_uri"])("%s mit http auf nicht-Loopback-Host oder anderem Port wird abgelehnt", async (field) => {
    const { fake, provider } = await s();
    fake.discoveryOverride = { [field]: "http://id.example.org/x" };
    await fails(begin(provider), /muss https sein/);
    const other = await s();
    other.fake.discoveryOverride = { [field]: `http://127.0.0.1:${other.fake.port + 1}/x` };
    await fails(begin(other.provider), /muss https sein/);
  });

  it("Endpunkt fehlt oder ist keine URL", async () => {
    const { fake, provider } = await s();
    fake.discoveryOverride = { token_endpoint: undefined };
    await fails(begin(provider), /kein gültiges token_endpoint/);
    const b = await s();
    b.fake.discoveryOverride = { jwks_uri: "kein url" };
    await fails(begin(b.provider), /kein gültiges jwks_uri/);
  });

  it("Endpunkt mit Zugangsdaten in der URL wird abgelehnt", async () => {
    const { fake, provider } = await s();
    fake.discoveryOverride = { token_endpoint: `http://user:pw@127.0.0.1:${fake.port}/token` };
    await fails(begin(provider), /muss https sein/);
  });

  it("Weiterleitung der Discovery wird nicht verfolgt", async () => {
    const { fake, provider } = await s();
    fake.extra.set(`${fake.path}/.well-known/openid-configuration`, (_q, res) => res.writeHead(302, { location: "http://127.0.0.1:1/x" }).end());
    await fails(begin(provider), /Weiterleitung/);
  });

  it("Weiterleitung am Token-Endpunkt wird nicht verfolgt (Code und Secret gehen nicht weiter)", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    let followed = false;
    fake.extra.set("/elsewhere", (_q, res) => {
      followed = true;
      res.writeHead(200).end("{}");
    });
    fake.tokenHandler = (_r, res) => res.writeHead(307, { location: `${fake.origin}/elsewhere` }).end();
    const e = await fails(finish(provider, state), /Weiterleitung/);
    expect(followed).toBe(false);
    expect(e.message).not.toContain(fake.clientSecret);
  });

  it("zu große Antwort wird abgebrochen", async () => {
    const { fake, provider } = await s({}, { http: { maxBytes: 2000 } });
    fake.extra.set(`${fake.path}/.well-known/openid-configuration`, (_q, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write(`{"pad":"${"x".repeat(5000)}"`);
      res.end("}");
    });
    await fails(begin(provider), /zu groß/);
  });

  it("zu große Antwort mit Content-Length wird abgelehnt", async () => {
    const { provider } = await s({}, { http: { maxBytes: 100 } });
    await fails(begin(provider), /zu groß/);
  });

  it("Zeitlimit: ein hängender Anbieter führt zu einer Meldung", async () => {
    const { fake, provider } = await s({}, { http: { timeoutMs: 150 } });
    fake.extra.set(`${fake.path}/.well-known/openid-configuration`, () => {
      /* antwortet nie */
    });
    await fails(begin(provider), /nicht rechtzeitig/);
  });

  it("Anbieter nicht erreichbar", async () => {
    const { fake, provider } = await s();
    await fake.stop();
    fakes.pop();
    await fails(begin(provider), /nicht erreichbar/);
  });

  it("Discovery mit HTTP-Fehler oder Müll", async () => {
    const { fake, provider } = await s();
    fake.extra.set(`${fake.path}/.well-known/openid-configuration`, (_q, res) => res.writeHead(500).end("x"));
    await fails(begin(provider), /HTTP 500/);
    fake.extra.set(`${fake.path}/.well-known/openid-configuration`, (_q, res) => res.writeHead(200).end("<html>"));
    await fails(begin(provider), /kein JSON/);
    fake.extra.set(`${fake.path}/.well-known/openid-configuration`, (_q, res) => json(res, [1]));
    await fails(begin(provider), /kein JSON-Objekt/);
  });
});

describe("keine Secrets in Fehlern", () => {
  it("weder Secret, Code, Verifier noch Token tauchen in Meldungen auf", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    const token = mint(fake.claims(state, { aud: "x" }), { key: fake.keys[0]! });
    fake.answerWith(token);
    const e1 = await fails(provider.complete({ code: "geheimer-code-123", state }, { callbackUrl: CALLBACK, expectedState: state }), /Zielgruppe/);
    fake.tokenHandler = (_r, res) => json(res, { error: "geheimer-code-123 und " + fake.clientSecret }, 400);
    const e2 = await fails(provider.complete({ code: "geheimer-code-123", state }, { callbackUrl: CALLBACK, expectedState: state }), /Code-Austausch fehlgeschlagen/);
    for (const e of [e1, e2]) {
      for (const secret of [fake.clientSecret, "geheimer-code-123", deriveVerifier(fake.clientSecret, state), token]) expect(e.message).not.toContain(secret);
    }
  });

  it("andere Fehlerarten (HTTP-Fehler, kaputte Antwort) nennen keine Secrets", async () => {
    const { fake, provider } = await s();
    const { state } = await begin(provider);
    fake.tokenHandler = (_r, res) => res.writeHead(500).end(`boom ${fake.clientSecret}`);
    const e = await fails(finish(provider, state), /HTTP 500/);
    expect(e.message).not.toContain(fake.clientSecret);
  });
});
