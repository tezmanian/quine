import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OidcAuthProvider } from "../src/provider.js";
import { FakeProvider, json, mint } from "./fake-provider.js";
import { CALLBACK, quiet } from "./helpers.js";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe.skipIf(!hasOpenssl)("caFile gegen einen lokalen https-Server mit eigener Zertifizierungsstelle", () => {
  let dir: string;
  let server: Server;
  let port = 0;
  let caPem = "";
  const fake = new FakeProvider();

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "oidc-ca-"));
    const run = (...args: string[]) => {
      const r = spawnSync("openssl", args, { cwd: dir, encoding: "utf8" });
      if (r.status !== 0) throw new Error(`openssl ${args[0]} fehlgeschlagen: ${r.stderr}`);
    };
    run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=Test CA", "-addext", "basicConstraints=critical,CA:TRUE", "-addext", "keyUsage=critical,keyCertSign,cRLSign");
    run("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "srv.key", "-out", "srv.csr", "-subj", "/CN=localhost");
    writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\n");
    run("x509", "-req", "-in", "srv.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "srv.pem", "-days", "2", "-extfile", "ext.cnf");
    caPem = readFileSync(join(dir, "ca.pem"), "utf8");
    await fake.start();
    server = createHttpsServer({ key: readFileSync(join(dir, "srv.key")), cert: readFileSync(join(dir, "srv.pem")) }, (req, res) => {
      const base = `https://localhost:${port}`;
      const issuer = `${base}/realms/ca`;
      if (req.url === "/realms/ca/.well-known/openid-configuration") {
        return json(res, { issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` });
      }
      if (req.url === "/realms/ca/jwks") return json(res, { keys: fake.keys.map((k) => ({ ...k.publicKey.export({ format: "jwk" }), kid: k.kid, use: "sig", alg: k.alg })) });
      if (req.url === "/realms/ca/token") {
        req.resume();
        req.on("end", () => {
          json(res, { id_token: lastToken });
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
    await fake.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  let lastToken = "";
  const make = (caFile?: string) =>
    new OidcAuthProvider({
      secrets: async (n) => ({ OIDC_CLIENT_ID: fake.clientId, OIDC_CLIENT_SECRET: fake.clientSecret })[n],
      config: { issuer: `https://localhost:${port}/realms/ca`, ...(caFile ? { caFile } : {}) },
      log: quiet,
    });

  it("mit caFile klappt der volle Ablauf über https", async () => {
    const p = make(join(dir, "ca.pem"));
    const r = await p.start({ callbackUrl: CALLBACK });
    if (r.kind !== "redirect") throw new Error("redirect erwartet");
    fake.path = "/realms/ca";
    lastToken = mint({ ...fake.claims(r.state), iss: `https://localhost:${port}/realms/ca` }, { key: fake.keys[1]! });
    const id = await p.complete({ code: "c", state: r.state }, { callbackUrl: CALLBACK, expectedState: r.state });
    expect(id.subject).toBe("user-1");
    expect(caPem).toContain("BEGIN CERTIFICATE");
  });

  it("ohne caFile bleibt die TLS-Prüfung an: unbekannte Zertifizierungsstelle wird abgelehnt", async () => {
    await expect(make().start({ callbackUrl: CALLBACK })).rejects.toThrow(/nicht erreichbar/);
  });

  it("caFile fehlt oder ist kein PEM: klare Meldung", async () => {
    await expect(make(join(dir, "gibt-es-nicht.pem")).start({ callbackUrl: CALLBACK })).rejects.toThrow(/caFile .* nicht lesbar/);
    writeFileSync(join(dir, "kaputt.pem"), "kein zertifikat");
    await expect(make(join(dir, "kaputt.pem")).start({ callbackUrl: CALLBACK })).rejects.toThrow(/kein PEM-Zertifikat/);
  });
});
