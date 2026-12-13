import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SpawnedProcess } from "@quine/plugin-sdk";
import { DockerSandboxProvider, resolveConfig } from "../src/provider.js";
import { SandboxError } from "../src/errors.js";
import { spawnRunner } from "../src/runner.js";
import { makeRepo, tempDir } from "./helpers.js";

/**
 * Integrationstests mit einem echten Docker-Dienst. Sie werden übersprungen, wenn `docker` fehlt oder
 * der Dienst nicht läuft. Der erste Lauf baut das Standard-Image (Node, Git, Agent-CLIs): das dauert
 * einige Minuten und braucht Internet. Mit QUINE_TEST_INTERNET=1 läuft zusätzlich ein Test, der einen
 * freigegebenen Host im Internet wirklich erreicht.
 */
function dockerAvailable(): boolean {
  // Ein frisch gestarteter Dienst (CI) antwortet manchmal erst nach einigen Sekunden: großzügige Grenze, ein zweiter Versuch.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 60_000, encoding: "utf8" });
      if (r.status === 0 && r.stdout.trim() !== "") return true;
    } catch {
      // nächster Versuch
    }
  }
  return false;
}
const available = dockerAvailable();

const docker = (...args: string[]) => spawnRunner("docker", args, { timeoutMs: 60_000 });

// Skripte, die im Container laufen (node -e …). Zeilenumbrüche für HTTP stehen als \r\n im Skript.
const CONNECT_DIRECT = String.raw`
const s = require('net').connect({ host: process.argv[1], port: Number(process.argv[2]), timeout: 4000 });
s.on('connect', () => { console.log('CONNECTED'); process.exit(0); });
s.on('error', (e) => { console.log('ERROR ' + e.code); process.exit(2); });
s.on('timeout', () => { console.log('TIMEOUT'); process.exit(3); });
`;
const VIA_PROXY = String.raw`
const u = new URL(process.env.HTTPS_PROXY);
const s = require('net').connect({ host: u.hostname, port: Number(u.port), timeout: 15000 });
let buf = '';
s.on('connect', () => s.write('CONNECT ' + process.argv[1] + ' HTTP/1.1\r\nHost: x\r\n\r\n'));
s.on('data', (d) => { buf += d; if (buf.includes('\r\n\r\n')) { console.log(buf.split('\r\n')[0]); s.destroy(); process.exit(0); } });
s.on('error', (e) => { console.log('ERROR ' + e.code); process.exit(2); });
s.on('timeout', () => { console.log('TIMEOUT'); process.exit(3); });
`;

describe.skipIf(!available)("Integration mit echtem Docker", () => {
  const workDir = tempDir("quine-sbx-it-");
  const provider = new DockerSandboxProvider(resolveConfig({ workDir, allowLocalRepos: true }));
  const created: string[] = [];

  async function create(input: Parameters<DockerSandboxProvider["create"]>[0]) {
    const ws = await provider.create(input);
    created.push(ws.id);
    return ws;
  }

  /** `false`, wenn Docker zwar antwortet, aber nicht bereit ist (Image-Bau oder Netz scheitern in der CI): dann werden die Tests übersprungen. */
  let ready = true;

  beforeAll(async () => {
    // Das erste create baut bei Bedarf das Standard-Image.
    const repo = await makeRepo();
    try {
      const ws = await provider.create({ repoUrl: repo, branch: "quine/warmup", networkAllow: [] });
      await provider.destroy(ws.id);
    } catch (error) {
      // Nur Umgebungsprobleme überspringen (Docker, Image, Container-Start); Fehler der Tests selbst bleiben rot.
      if (error instanceof SandboxError && ["docker_unavailable", "image_failed", "create_failed"].includes(error.code)) {
        ready = false;
        console.warn(`Docker-Integrationstests übersprungen: Docker ist nicht bereit (${error.code}): ${error.message.slice(0, 300)}`);
        return;
      }
      throw error;
    }
  }, 35 * 60_000);

  beforeEach((context) => {
    if (!ready) context.skip();
  });

  afterEach(async () => {
    for (const id of created.splice(0)) await provider.destroy(id).catch(() => undefined);
  }, 120_000);

  afterAll(async () => {
    // Aufräumen darf den Lauf nie rot machen (langsamer Dienst): Fehler und Zeitüberschreitung bleiben ohne Folgen.
    const ids = await provider.list().catch(() => [] as string[]);
    for (const id of ids) await provider.destroy(id).catch(() => undefined);
  }, 300_000);

  it("create → git status → destroy: Klon auf dem richtigen Branch, danach ist alles weg", async () => {
    const repo = await makeRepo();
    const ws = await create({ repoUrl: repo, branch: "quine/integration", networkAllow: [] });
    expect(ws.path).toBe("/workspace");

    const status = await ws.exec(["git", "status", "--porcelain", "--branch"]);
    expect(status.code).toBe(0);
    expect(status.stdout.split("\n")[0]).toBe("## quine/integration");
    expect((await ws.exec(["git", "log", "-1", "--format=%s"])).stdout.trim()).toBe("init");
    expect((await ws.exec(["pwd"])).stdout.trim()).toBe("/workspace");

    await provider.destroy(ws.id);
    expect((await docker("ps", "-a", "-q", "--filter", `name=quine-sbx-${ws.id}`)).stdout.trim()).toBe("");
    expect((await docker("network", "ls", "-q", "--filter", `name=quine-sbx-${ws.id}`)).stdout.trim()).toBe("");
    expect(existsSync(join(workDir, ws.id))).toBe(false);
    expect(await provider.list()).not.toContain(ws.id);
  }, 120_000);

  it("gitEnv: Klon eines nur mit Zugangsdaten erreichbaren Repos; hostPath gesetzt; der Wert steht nicht in docker inspect, Prozessen, Umgebung oder Klon", async () => {
    const SECRET = "tok_geheim_integration_77aa";
    const header = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`;
    const hosted = "https://example.test/acme/privat.git";
    const repo = await makeRepo();
    const ws = await create({
      repoUrl: hosted,
      branch: "quine/gitenv",
      networkAllow: [],
      gitEnv: {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: `url.${repo.replaceAll(String.fromCharCode(92), "/")}.insteadOf`,
        GIT_CONFIG_VALUE_0: hosted,
        GIT_CONFIG_KEY_1: "http.extraheader",
        GIT_CONFIG_VALUE_1: header,
      },
    });
    expect(ws.hostPath).toBe(join(workDir, ws.id));
    expect((await ws.exec(["git", "log", "-1", "--format=%s"])).stdout.trim()).toBe("init");

    for (const name of [`quine-sbx-${ws.id}`]) {
      const inspect = await docker("inspect", name);
      expect(inspect.stdout).not.toContain(SECRET);
      expect(inspect.stdout).not.toContain("GIT_CONFIG_KEY_1");
      expect(inspect.stdout).not.toContain(header);
    }
    const env = await ws.exec(["env"]);
    expect(env.stdout).not.toContain(SECRET);
    expect(env.stdout).not.toContain("GIT_CONFIG_KEY_1");
    const config = await ws.exec(["cat", "/workspace/.git/config"]);
    expect(config.stdout).not.toMatch(/extraheader|insteadOf/i);
    expect(config.stdout).not.toContain(SECRET);
  }, 120_000);

  it("Schreibrechte: Klon schreibbar (auf dem Host sichtbar), Anmeldeordner nur lesend, Rest des Dateisystems schreibgeschützt, ohne Rechte", async () => {
    const repo = await makeRepo();
    const cred = join(tempDir(), "cred");
    mkdirSync(cred);
    writeFileSync(join(cred, "geheim.txt"), "token\n");
    const ws = await create({
      repoUrl: repo,
      branch: "quine/rechte",
      networkAllow: [],
      mounts: [{ host: cred, container: "/mnt/cred", readOnly: true }],
    });

    expect((await ws.exec(["sh", "-c", "echo neu > /workspace/neu.txt"])).code).toBe(0);
    expect(readFileSync(join(workDir, ws.id, "neu.txt"), "utf8")).toBe("neu\n");

    expect((await ws.exec(["cat", "/mnt/cred/geheim.txt"])).stdout).toBe("token\n");
    expect((await ws.exec(["sh", "-c", "echo x > /mnt/cred/neu.txt"])).code).not.toBe(0);
    expect(existsSync(join(cred, "neu.txt"))).toBe(false);

    expect((await ws.exec(["sh", "-c", "touch /etc/quine-test"])).code).not.toBe(0);
    expect((await ws.exec(["sh", "-c", "echo hi > /tmp/x && cat /tmp/x"])).stdout.trim()).toBe("hi");
    expect((await ws.exec(["id", "-u"])).stdout.trim()).not.toBe("0");
    expect((await ws.exec(["sh", "-c", "grep CapEff /proc/self/status"])).stdout).toMatch(/CapEff:\s+0000000000000000/);
    expect((await ws.exec(["sh", "-c", "grep NoNewPrivs /proc/self/status"])).stdout).toMatch(/NoNewPrivs:\s+1/);
  }, 120_000);

  it("pnpm ist im Image fest eingebaut: `pnpm --version` liefert die Version aus packageManager, ohne Netz-Download (readOnlyRootfs, Proxy ohne erlaubte Hosts)", async () => {
    const root = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "..", "package.json"), "utf8")) as { packageManager: string };
    const expected = /^pnpm@(\d+\.\d+\.\d+)/.exec(root.packageManager)![1]!;
    const repo = await makeRepo();
    // Ein Host in networkAllow, der nicht zum npm-Registry gehört: ein Nachladen von pnpm würde scheitern.
    const ws = await create({ repoUrl: repo, branch: "quine/pnpm", networkAllow: ["example.test"] });
    const r = await ws.exec(["pnpm", "--version"], { timeoutMs: 60_000 });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(expected);
  }, 120_000);

  it("/tmp und TMPDIR erlauben exec: ein Skript mit Shebang läuft von dort (nosuid bleibt)", async () => {
    const repo = await makeRepo();
    const ws = await create({ repoUrl: repo, branch: "quine/tmp-exec", networkAllow: [] });
    for (const dir of ["/tmp", "${TMPDIR:-/tmp}"]) {
      const r = await ws.exec(["sh", "-c", `d="${dir}"; printf '#!/bin/sh\\necho laeuft\\n' > "$d/quine-exec.sh" && chmod +x "$d/quine-exec.sh" && "$d/quine-exec.sh"`]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout.trim()).toBe("laeuft");
    }
    const mount = (await ws.exec(["sh", "-c", "grep ' /tmp ' /proc/mounts"])).stdout;
    expect(mount).toMatch(/nosuid/);
    expect(mount).not.toMatch(/noexec/);
  }, 120_000);

  it("exec mit Zeitlimit: Code 124, der Container lebt weiter", async () => {
    const repo = await makeRepo();
    const ws = await create({ repoUrl: repo, branch: "quine/timeout", networkAllow: [] });
    const started = Date.now();
    const slow = await ws.exec(["sleep", "60"], { timeoutMs: 1500 });
    expect(slow.code).toBe(124);
    expect(slow.stderr).toContain("Zeitlimit");
    expect(Date.now() - started).toBeLessThan(20_000);
    expect((await ws.exec(["echo", "noch da"])).stdout.trim()).toBe("noch da");
  }, 120_000);

  it("ohne erlaubte Hosts: gar kein Netz (auch nicht am Proxy vorbei)", async () => {
    const repo = await makeRepo();
    const ws = await create({ repoUrl: repo, branch: "quine/offline", networkAllow: [] });
    const direct = await ws.exec(["node", "-e", CONNECT_DIRECT, "1.1.1.1", "443"], { timeoutMs: 30_000 });
    expect(direct.stdout).not.toContain("CONNECTED");
    expect(direct.code).not.toBe(0);
    expect((await docker("ps", "-a", "-q", "--filter", `name=quine-sbx-${ws.id}-proxy`)).stdout.trim()).toBe(""); // kein Proxy
  }, 120_000);

  it("nicht erlaubte Hosts sind nicht erreichbar: weder am Proxy vorbei noch über ihn; erlaubte kommen bis zur Namensauflösung", async () => {
    const repo = await makeRepo();
    const ws = await create({ repoUrl: repo, branch: "quine/allowlist", networkAllow: ["allowed.example.test"] });

    // 1. Direkte Verbindung (Proxy-Variablen ignoriert): keine Route nach außen.
    const direct = await ws.exec(["node", "-e", CONNECT_DIRECT, "1.1.1.1", "443"], { timeoutMs: 30_000 });
    expect(direct.stdout).not.toContain("CONNECTED");
    expect(direct.code).not.toBe(0);

    // 2. Über den Proxy: nicht freigegebener Host und nicht freigegebener Port: 403.
    const denied = await ws.exec(["node", "-e", VIA_PROXY, "example.org:443"], { timeoutMs: 30_000 });
    expect(denied.stdout.trim()).toBe("HTTP/1.1 403 Forbidden");
    const wrongPort = await ws.exec(["node", "-e", VIA_PROXY, "allowed.example.test:22"], { timeoutMs: 30_000 });
    expect(wrongPort.stdout.trim()).toBe("HTTP/1.1 403 Forbidden");
    const ipLiteral = await ws.exec(["node", "-e", VIA_PROXY, "1.1.1.1:443"], { timeoutMs: 30_000 });
    expect(ipLiteral.stdout.trim()).toMatch(/^HTTP\/1\.1 (400|403) /);

    // 3. Freigegebener Host: wird nicht verweigert (.test lässt sich nicht auflösen: 502).
    const allowed = await ws.exec(["node", "-e", VIA_PROXY, "allowed.example.test:443"], { timeoutMs: 30_000 });
    expect(allowed.stdout.trim()).toMatch(/^HTTP\/1\.1 502 /);

    // 4. Der Proxy hat es protokolliert: Host und Port, nichts weiter.
    const logs = await docker("logs", `quine-sbx-${ws.id}-proxy`);
    const log = logs.stdout + logs.stderr;
    expect(log).toContain("DENY CONNECT example.org:443");
    // Der Proxy löst den Namen vor dem ALLOW auf (Schutz vor internen Adressen). Der freigegebene Host
    // scheitert deshalb erst an der Namensauflösung, nie an der Allowlist.
    expect(log).toContain("DENY CONNECT allowed.example.test:443 Name nicht auflösbar");
    expect(log).not.toMatch(/allowed\.example\.test:443 Host nicht freigegeben/);
  }, 180_000);

  it("die Sandbox erreicht den Rechner des Workers nicht", async () => {
    const server = net.createServer((s) => s.end("host\n"));
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/host", networkAllow: ["allowed.example.test"] });
      for (const host of ["host.docker.internal", "172.17.0.1", "192.168.65.254"]) {
        const r = await ws.exec(["node", "-e", CONNECT_DIRECT, host, String(port)], { timeoutMs: 30_000 });
        expect([host, r.stdout.includes("CONNECTED")]).toEqual([host, false]);
      }
    } finally {
      server.close();
    }
  }, 120_000);

  it.skipIf(process.env.QUINE_TEST_INTERNET !== "1")("freigegebener Host im Internet ist erreichbar, ein anderer nicht", async () => {
    const repo = await makeRepo();
    const ws = await create({ repoUrl: repo, branch: "quine/internet", networkAllow: ["example.org"] });
    const ok = await ws.exec(["node", "-e", "fetch('https://example.org').then(r => console.log(r.status), e => { console.log('FEHLER ' + e.cause?.code); process.exit(1); })"], { timeoutMs: 60_000 });
    expect(ok.stdout.trim()).toBe("200");
    const other = await ws.exec(["node", "-e", "fetch('https://example.com').then(r => console.log(r.status), e => { console.log('FEHLER'); process.exit(1); })"], { timeoutMs: 60_000 });
    expect(other.stdout).toContain("FEHLER");
  }, 180_000);

  describe("Workspace.spawn (Streaming)", () => {
    async function readAll(p: SpawnedProcess): Promise<{ line: string; at: number }[]> {
      const seen: { line: string; at: number }[] = [];
      for await (const line of p.lines) seen.push({ line, at: Date.now() });
      return seen;
    }

    it("liefert mehrere Zeilen mit Pausen fortlaufend, nicht erst am Ende; stderr und Exitcode stimmen", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/stream", networkAllow: [] });
      const started = Date.now();
      const p = ws.spawn(["sh", "-c", "for i in 1 2 3; do echo zeile$i; sleep 1; done; echo fehler >&2; exit 3"]);
      const seen = await readAll(p);
      const end = Date.now();
      expect(seen.map((s) => s.line)).toEqual(["zeile1", "zeile2", "zeile3"]);
      // Die erste Zeile kam lange vor dem Ende (≈ 3 s) an, und zwischen den Zeilen lag etwa eine Sekunde.
      expect(end - (seen[0]?.at ?? end)).toBeGreaterThan(1500);
      expect((seen[1]?.at ?? 0) - (seen[0]?.at ?? 0)).toBeGreaterThan(600);
      expect((seen[2]?.at ?? 0) - (seen[1]?.at ?? 0)).toBeGreaterThan(600);
      expect(await p.wait()).toEqual({ code: 3 });
      expect(p.stderr().trim()).toBe("fehler");
      expect(end - started).toBeLessThan(30_000);
    }, 120_000);

    it("stdin wird geschrieben und geschlossen; Umlaute und lange Zeilen bleiben heil", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/stdin", networkAllow: [] });
      const long = "ä".repeat(200_000);
      const p = ws.spawn(["cat"], { stdin: `Grüße 🚀\n${long}\n` });
      const lines = (await readAll(p)).map((s) => s.line);
      expect(lines).toEqual(["Grüße 🚀", long]);
      expect(await p.wait()).toEqual({ code: 0 });
    }, 120_000);

    it("Zeitlimit: Code 124, der Prozess ist im Container weg", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/limit", networkAllow: [] });
      const started = Date.now();
      const p = ws.spawn(["sleep", "62"], { timeoutMs: 2000 });
      expect(await p.wait()).toEqual({ code: 124 });
      expect(Date.now() - started).toBeLessThan(25_000);
      const left = await ws.exec(["sh", "-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f 2>/dev/null; echo; done | grep -c 'sleep 6[2]' || true"]);
      expect(left.stdout.trim()).toBe("0");
    }, 120_000);

    it("kill: SIGTERM erreicht den Prozess im Container; er ist danach weg, der Container lebt weiter", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/kill", networkAllow: [] });
      const p = ws.spawn(["sleep", "61"]);
      await new Promise((r) => setTimeout(r, 1500));
      const started = Date.now();
      await p.kill();
      expect(Date.now() - started).toBeLessThan(10_000);
      const { code } = await p.wait();
      expect(code).not.toBe(0);
      const left = await ws.exec(["sh", "-c", "for f in /proc/[0-9]*/cmdline; do tr '\\0' ' ' < $f 2>/dev/null; echo; done | grep -c 'sleep 6[1]' || true"]);
      expect(left.stdout.trim()).toBe("0");
      expect((await ws.exec(["echo", "lebt"])).stdout.trim()).toBe("lebt");
    }, 120_000);

    it("kill beendet auch einen Prozess, der SIGTERM ignoriert (SIGKILL nach 5 s)", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/kill9", networkAllow: [] });
      const p = ws.spawn(["sh", "-c", "trap '' TERM; while true; do sleep 1; done"]);
      await new Promise((r) => setTimeout(r, 1500));
      const started = Date.now();
      await p.kill();
      expect(Date.now() - started).toBeGreaterThan(4000);
      expect(Date.now() - started).toBeLessThan(20_000);
      expect((await p.wait()).code).not.toBe(0);
    }, 120_000);

    it("env gilt nur für diesen Prozess und ist weder in docker inspect noch im Container sonst sichtbar", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/env", networkAllow: [] });
      const secret = `geheim-${Math.random().toString(36).slice(2)}-${Date.now()}`;
      const p = ws.spawn(["sh", "-c", 'echo "wert=$QUINE_TEST_SECRET"'], { env: { QUINE_TEST_SECRET: secret } });
      expect((await readAll(p)).map((s) => s.line)).toEqual([`wert=${secret}`]);
      expect(await p.wait()).toEqual({ code: 0 });

      const inspect = await docker("inspect", `quine-sbx-${ws.id}`);
      expect(inspect.code).toBe(0);
      expect(inspect.stdout).not.toContain(secret);
      // Ein anderer Prozess im selben Container sieht die Variable nicht.
      const other = await ws.exec(["sh", "-c", 'echo "wert=$QUINE_TEST_SECRET"']);
      expect(other.stdout.trim()).toBe("wert=");
      expect(JSON.stringify(await docker("logs", `quine-sbx-${ws.id}`))).not.toContain(secret);
    }, 120_000);

    it("läuft im Klon /workspace und im Netz der Sandbox (kein Zugang nach außen)", async () => {
      const repo = await makeRepo();
      const ws = await create({ repoUrl: repo, branch: "quine/ort", networkAllow: [] });
      const p = ws.spawn(["sh", "-c", "pwd; git branch --show-current"]);
      expect((await readAll(p)).map((s) => s.line)).toEqual(["/workspace", "quine/ort"]);
    }, 120_000);
  });

  it("zweites Repo als Mount unter /workspace/<id>: sichtbar, beschreibbar, Commit je Repo auf dem Host", async () => {
    const repo2 = await makeRepo();
    const root = tempDir("quine-sbx-repos-");
    const second = join(root, "api");
    expect(spawnSync("git", ["clone", "-q", repo2, second]).status).toBe(0);
    const multi = new DockerSandboxProvider(resolveConfig({ workDir, allowLocalRepos: true, writableMountRoots: [root] }));
    const repo = await makeRepo();
    const ws = await multi.create({ repoUrl: repo, branch: "quine/multi", networkAllow: [], mounts: [{ host: second, container: "/workspace/api", readOnly: false }] });
    created.push(ws.id);
    try {
      expect((await ws.exec(["git", "-C", "/workspace/api", "log", "-1", "--format=%s"])).stdout.trim()).toBe("init");
      expect((await ws.exec(["sh", "-c", "echo zwei > /workspace/api/neu.txt && echo eins > /workspace/neu.txt"])).code).toBe(0);
      // Mountpunkt im Klon des Haupt-Repos: sichtbar machen, was Docker dort anlegt (Eigentümer, git status)
      const main = ws.hostPath as string;
      expect((await ws.exec(["git", "status", "--porcelain"])).stdout).toContain("neu.txt");
      expect(existsSync(join(main, "api"))).toBe(true);
      const hostGit = (cwd: string, ...a: string[]) =>
        spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, encoding: "utf8" });
      for (const [dir, file] of [[main, "neu.txt"], [second, "neu.txt"]] as const) {
        expect(hostGit(dir, "add", file).status).toBe(0);
        expect(hostGit(dir, "commit", "-q", "-m", "neu").status).toBe(0);
        expect(hostGit(dir, "log", "-1", "--format=%s").stdout.trim()).toBe("neu");
      }
      expect(readFileSync(join(second, "neu.txt"), "utf8").trim()).toBe("zwei");
    } finally {
      await multi.destroy(ws.id).catch(() => undefined);
    }
  }, 180_000);

  it("fehlgeschlagenes create räumt auf: kein Container, kein Netz, kein Ordner", async () => {
    const repo = await makeRepo();
    const id = "01938a00-0000-7000-8000-0000000000aa";
    const failing = new DockerSandboxProvider(resolveConfig({ workDir, allowLocalRepos: true }), { newId: () => id });
    const error = await failing.create({ repoUrl: repo, branch: "quine/fehler", networkAllow: ["allowed.example.test"], image: "quine-gibt-es-nicht:0" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SandboxError);
    expect((await docker("ps", "-a", "-q", "--filter", `name=quine-sbx-${id}`)).stdout.trim()).toBe("");
    expect((await docker("network", "ls", "-q", "--filter", `name=quine-sbx-${id}`)).stdout.trim()).toBe("");
    expect(existsSync(join(workDir, id))).toBe(false);
  }, 180_000);
});

describe.skipIf(available)("Integration ohne Docker", () => {
  it("wird übersprungen: kein laufender Docker-Dienst (die Tests oben benötigen ihn)", async () => {
    // Ohne Dienst muss create sauber und früh scheitern, nicht mit einem unklaren Fehler.
    const provider = new DockerSandboxProvider(resolveConfig({ workDir: join(tempDir(), "w"), allowLocalRepos: true }));
    const repo = await makeRepo();
    await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "docker_unavailable" });
  });
});
