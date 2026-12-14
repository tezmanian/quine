import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Logger } from "@quine/plugin-sdk";
import { GitLabProvider, ScmError } from "../src/index.js";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const TOKEN = ["glpat", "ca", "test", "token"].join("_");

// Ein lokaler https-Server mit selbst ausgestelltem Zertifikat: ohne caFile muss die Prüfung scheitern, mit caFile gelingen.
let dir = "";
let server: Server | undefined;
let base = "";
let seenAuth: string | undefined;
let haveOpenssl = true;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "quine-ca-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "ca.pem"), "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
  } catch {
    haveOpenssl = false;
    return;
  }
  server = createServer({ key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "ca.pem")) }, (req, res) => {
    seenAuth = req.headers["private-token"] as string | undefined;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ iid: 1, web_url: "u", state: "opened", sha: "a".repeat(40), detailed_merge_status: "mergeable" }));
  });
  await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r));
  base = `https://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  rmSync(dir, { recursive: true, force: true });
});

const make = (caFile?: string) => new GitLabProvider({ secrets: async () => TOKEN, log: quiet, baseUrl: base, caFile });

describe("caFile", () => {
  it("mit eigenem Zertifikat gelingt die Anfrage; das Token geht im Header", async (ctx) => {
    if (!haveOpenssl) return ctx.skip();
    const pr = await make(join(dir, "ca.pem")).getPullRequest(`${base}/a/b`, 1);
    expect(pr.state).toBe("open");
    expect(seenAuth).toBe(TOKEN);
  });

  it("ohne caFile bleibt die TLS-Prüfung an: das unbekannte Zertifikat wird abgelehnt", async (ctx) => {
    if (!haveOpenssl) return ctx.skip();
    const error = await make().getPullRequest(`${base}/a/b`, 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ScmError);
    expect((error as ScmError).message).toMatch(/nicht erreichbar/);
  });

  it("eine fremde CA-Datei hilft nicht; eine unlesbare oder keine PEM-Datei gibt eine klare Meldung", async (ctx) => {
    if (!haveOpenssl) return ctx.skip();
    const other = join(dir, "kaputt.pem");
    writeFileSync(other, "kein zertifikat");
    await expect(make(other).getPullRequest(`${base}/a/b`, 1)).rejects.toThrow(/PEM/);
    await expect(make(join(dir, "gibt-es-nicht.pem")).getPullRequest(`${base}/a/b`, 1)).rejects.toThrow(/nicht lesbar/);
  });
});
