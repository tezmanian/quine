import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DockerSandboxProvider, IMAGE_DIR, IMAGE_REVISION, REBUILD_BACKOFF_MS, clampCpus, resolveConfig } from "../src/provider.js";
import { SandboxError } from "../src/errors.js";
import { ID1, ID2, fakeDocker, makeRepo, setupProvider, tempDir } from "./helpers.js";

const ALLOW = ["api.github.com", "*.npmjs.org"];
const names = (id: string) => ({
  container: `quine-sbx-${id}`,
  proxy: `quine-sbx-${id}-proxy`,
  internal: `quine-sbx-${id}-int`,
  egress: `quine-sbx-${id}-egress`,
});

/** Erste Wörter jedes Docker-Aufrufs: "network create", "run", … */
const verbs = (calls: string[][]) => calls.map((c) => (c[0] === "network" || c[0] === "image" ? `${c[0]} ${c[1]}` : (c[0] as string)));
const runCalls = (calls: string[][]) => calls.filter((c) => c[0] === "run");
const named = (calls: string[][], name: string) => calls.find((c) => c[0] === "run" && c[c.indexOf("--name") + 1] === name);

describe("create mit gitEnv und hostPath", () => {
  const SECRET = "tok_geheim_0a1b2c3d4e5f";
  const HOSTED = "https://example.test/acme/privat.git";

  it("setzt hostPath auf den Klon; gitEnv wirkt nur beim Klonen und taucht in keinem Docker-Aufruf, Log oder Klon auf", async () => {
    const { provider, workDir, calls, repo } = await setupProvider({ ids: [ID1] });
    const ws = await provider.create({
      repoUrl: HOSTED,
      branch: "quine/t1",
      networkAllow: ALLOW,
      gitEnv: {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: `url.${repo.replaceAll(String.fromCharCode(92), "/")}.insteadOf`,
        GIT_CONFIG_VALUE_0: HOSTED,
        GIT_CONFIG_KEY_1: "http.extraheader",
        GIT_CONFIG_VALUE_1: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${SECRET}`).toString("base64")}`,
      },
    });
    expect(ws.hostPath).toBe(join(workDir, ID1));
    expect(existsSync(join(workDir, ID1, "README.md"))).toBe(true);
    const everything = JSON.stringify(calls);
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(Buffer.from(`x-access-token:${SECRET}`).toString("base64"));
    expect(everything).not.toContain("GIT_CONFIG_KEY_1");
    expect(everything).not.toContain("extraheader");
    expect(readFileSync(join(workDir, ID1, ".git", "config"), "utf8")).not.toMatch(/extraheader|insteadOf/i);
  });

  it("ohne passende gitEnv scheitert das Klonen mit clone_failed, ohne dass etwas angelegt wird", async () => {
    const { provider, calls } = await setupProvider({ ids: [ID1] });
    await expect(provider.create({ repoUrl: HOSTED, branch: "quine/t1", networkAllow: [] })).rejects.toMatchObject({ code: "clone_failed" });
    expect(runCalls(calls)).toEqual([]);
  });
});

describe("create", () => {
  it("klont, legt Netze an, startet Proxy und Container in der richtigen Reihenfolge", async () => {
    const { provider, workDir, calls, repo } = await setupProvider({ ids: [ID1] });
    const credentials = tempDir();
    mkdirSync(join(credentials, ".claude"));
    const ws = await provider.create({
      repoUrl: repo,
      branch: "quine/t1",
      networkAllow: ALLOW,
      mounts: [{ host: join(credentials, ".claude"), container: "/home/agent/.claude", readOnly: true }],
    });

    expect(ws.id).toBe(ID1);
    expect(ws.path).toBe("/workspace");
    expect(ws.branch).toBe("quine/t1");
    expect(typeof ws.exec).toBe("function");
    expect(verbs(calls)).toEqual([
      "version",
      "image inspect",
      "image inspect",
      "network create",
      "network create",
      "run",
      "network connect",
      "exec",
      "info", // Zahl der CPUs von Docker (cpus begrenzen), einmal je Provider
      "run",
      "inspect",
    ]);
    // Der Klon liegt unter dem Arbeitsordner, auf dem richtigen Branch.
    expect(readFileSync(join(workDir, ID1, "README.md"), "utf8").replace(/\r\n/g, "\n")).toBe("# Test\n");
    expect(readFileSync(join(workDir, ID1, ".git", "HEAD"), "utf8").trim()).toBe("ref: refs/heads/quine/t1");

    const n = names(ID1);
    const sandbox = named(calls, n.container) as string[];
    const proxy = named(calls, n.proxy) as string[];
    expect(sandbox[sandbox.indexOf("--network") + 1]).toBe(n.internal);
    expect(proxy[proxy.indexOf("--network") + 1]).toBe(n.internal); // der Proxy startet nur im internen Netz …
    expect(calls.find((c) => c[0] === "network" && c[1] === "connect")).toEqual(["network", "connect", n.egress, n.proxy]); // … und bekommt danach den Zugang nach außen
    expect(proxy).toContain("QUINE_ALLOW=api.github.com,*.npmjs.org");
    expect(sandbox).toContain(`HTTPS_PROXY=http://${n.proxy}:3128`);
    expect(sandbox).toContain(`type=bind,source=${join(workDir, ID1)},target=/workspace`);
    expect(sandbox).toContain(`type=bind,source=${join(credentials, ".claude")},target=/home/agent/.claude,readonly`);
    expect(sandbox[sandbox.length - 3]).toBe("quine-sandbox:latest");
  });

  it("ohne erlaubte Hosts: kein Proxy, kein Egress-Netz, keine Proxy-Variablen: gar kein Netz", async () => {
    const { provider, calls, repo } = await setupProvider({ ids: [ID1] });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    expect(verbs(calls)).toEqual(["version", "image inspect", "network create", "info", "run", "inspect"]);
    const networks = calls.filter((c) => c[0] === "network");
    expect(networks).toHaveLength(1);
    expect(networks[0]).toContain("--internal");
    expect(runCalls(calls)).toHaveLength(1);
    expect((runCalls(calls)[0] as string[]).some((a) => /proxy/i.test(a))).toBe(false);
  });

  it("baut das Standard-Image einmal, wenn es fehlt; Docker bekommt den Ordner image/ als Kontext", async () => {
    let built = false;
    const { provider, calls, repo } = await setupProvider({
      ids: [ID1],
      handler: (args) => {
        if (args[0] === "image" && args[1] === "inspect") return { code: built ? 0 : 1, stderr: built ? "" : "Error: No such image" };
        if (args[0] === "build") {
          built = true;
          return {};
        }
        return undefined;
      },
    });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW });
    const builds = calls.filter((c) => c[0] === "build");
    expect(builds).toEqual([["build", "--tag", "quine-sandbox:latest", IMAGE_DIR]]);
    expect(existsSync(join(IMAGE_DIR, "Dockerfile"))).toBe(true);
    expect(existsSync(join(IMAGE_DIR, "egress-proxy.mjs"))).toBe(true);
  });

  it("Image-Bau schlägt fehl: image_failed, nichts bleibt zurück", async () => {
    const { provider, workDir, repo } = await setupProvider({
      ids: [ID1],
      handler: (args) => (args[0] === "image" ? { code: 1 } : args[0] === "build" ? { code: 1, stderr: "npm ERR! network" } : undefined),
    });
    await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "image_failed" });
    expect(existsSync(join(workDir, ID1))).toBe(false);
  });

  it("autoBuildImage=false und fremde Images: kein Prüfen, kein Bauen (Docker holt selbst)", async () => {
    const off = await setupProvider({ ids: [ID1], config: { autoBuildImage: false } });
    await off.provider.create({ repoUrl: off.repo, branch: "b", networkAllow: [] });
    expect(verbs(off.calls)).not.toContain("image inspect");

    const custom = await setupProvider({ ids: [ID1] });
    await custom.provider.create({ repoUrl: custom.repo, branch: "b", networkAllow: ALLOW, image: "node:22" });
    expect(custom.calls.filter((c) => c[0] === "image")).toHaveLength(1); // nur für den Proxy, der das Standard-Image braucht
    const sandbox = named(custom.calls, names(ID1).container) as string[];
    expect(sandbox[sandbox.length - 3]).toBe("node:22");
    const proxy = named(custom.calls, names(ID1).proxy) as string[];
    expect(proxy).toContain("quine-sandbox:latest");
  });

  it("legt für jede Sandbox eigene Namen, Netze und Ordner an", async () => {
    const { provider, workDir, calls, repo } = await setupProvider({ ids: [ID1, ID2] });
    const [a, b] = await Promise.all([
      provider.create({ repoUrl: repo, branch: "a", networkAllow: ALLOW }),
      provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW }),
    ]);
    expect(new Set([a.id, b.id]).size).toBe(2);
    expect(existsSync(join(workDir, a.id))).toBe(true);
    expect(existsSync(join(workDir, b.id))).toBe(true);
    const networks = calls.filter((c) => c[0] === "network" && c[1] === "create").map((c) => c[c.length - 1]);
    expect(new Set(networks).size).toBe(4);
  });

  it("Docker nicht erreichbar: docker_unavailable, bevor geklont oder angelegt wird", async () => {
    const { provider, workDir, calls, repo } = await setupProvider({
      ids: [ID1],
      handler: (args) => (args[0] === "version" ? { code: 1, stderr: "error during connect: open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified." } : undefined),
    });
    const error = await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("docker_unavailable");
    expect((error as SandboxError).message).toContain("Docker ist nicht erreichbar");
    expect(verbs(calls)).toEqual(["version"]);
    expect(existsSync(join(workDir, ID1))).toBe(false);
  });

  it("docker nicht installiert (Code 127): docker_unavailable", async () => {
    const { provider, repo } = await setupProvider({
      handler: (args) => (args[0] === "version" ? { code: 127, stderr: "Programm nicht gefunden: docker" } : undefined),
    });
    await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "docker_unavailable" });
  });

  it("ping meldet die Version des Docker-Dienstes", async () => {
    const { provider } = await setupProvider();
    expect(await provider.ping()).toEqual({ serverVersion: "27.3.1" });
  });

  describe("ungültige Eingaben: abgelehnt, bevor Docker oder Git etwas tun", () => {
    const cases: [string, (repo: string) => Parameters<DockerSandboxProvider["create"]>[0]][] = [
      ["IP-Adresse in networkAllow", (repo) => ({ repoUrl: repo, branch: "b", networkAllow: ["1.2.3.4"] })],
      ["* in networkAllow", (repo) => ({ repoUrl: repo, branch: "b", networkAllow: ["*"] })],
      ["URL in networkAllow", (repo) => ({ repoUrl: repo, branch: "b", networkAllow: ["https://github.com"] })],
      ["Option als Image", (repo) => ({ repoUrl: repo, branch: "b", networkAllow: [], image: "--privileged" })],
      ["Option als Branch", (repo) => ({ repoUrl: repo, branch: "--upload-pack=x", networkAllow: [] })],
      ["Mount ohne Quelle", (repo) => ({ repoUrl: repo, branch: "b", networkAllow: [], mounts: [{ host: join(tempDir(), "weg"), container: "/x", readOnly: true }] })],
      ["beschreibbarer Mount", (repo) => ({ repoUrl: repo, branch: "b", networkAllow: [], mounts: [{ host: tempDir(), container: "/x", readOnly: false }] })],
    ];
    it.each(cases)("%s", async (_label, make) => {
      const { provider, workDir, calls, repo } = await setupProvider({ ids: [ID1] });
      await expect(provider.create(make(repo))).rejects.toMatchObject({ code: "invalid_input" });
      expect(calls.filter((c) => c[0] !== "rm")).toEqual([]);
      expect(existsSync(join(workDir, ID1))).toBe(false);
    });
  });

  it("repoUrl: lokale Pfade sind ohne allowLocalRepos verboten", async () => {
    const { provider, repo } = await setupProvider({ config: { allowLocalRepos: false } });
    await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("localRepoRoots: nur Repos unter den Ordnern, ohne allowLocalRepos", async () => {
    const probe = tempDir();
    const inside = join(probe, "repo");
    mkdirSync(inside);
    const { provider, repo } = await setupProvider({ ids: [ID1], config: { allowLocalRepos: false, localRepoRoots: [probe] } });
    await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "invalid_input" });
    // Ein Repo unter dem Ordner wird angenommen (hier ist es kein Git-Repo: der Klon scheitert, nicht die Prüfung).
    await expect(provider.create({ repoUrl: inside, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "clone_failed" });
  });

  it("beschreibbarer Mount unter writableMountRoots ist erlaubt", async () => {
    const root = tempDir();
    const { provider, calls, repo } = await setupProvider({ ids: [ID1], config: { writableMountRoots: [root] } });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [], mounts: [{ host: root, container: "/data", readOnly: false }] });
    const sandbox = named(calls, names(ID1).container) as string[];
    expect(sandbox).toContain(`type=bind,source=${root},target=/data`);
  });

  it("meldet die Fähigkeit multiRepoMounts; Mount nach /workspace/<id> erreicht die docker-Argumente", async () => {
    const root = tempDir();
    const { provider, calls, repo } = await setupProvider({ ids: [ID1], config: { writableMountRoots: [root] } });
    expect(provider.capabilities.multiRepoMounts).toBe(true);
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [], mounts: [{ host: root, container: "/workspace/api", readOnly: false }] });
    expect(named(calls, names(ID1).container) as string[]).toContain(`type=bind,source=${root},target=/workspace/api`);
  });

  describe("Fehler mitten im Anlegen räumen alles auf", () => {
    const expectCleanup = (calls: string[][], id: string, workDir: string) => {
      const n = names(id);
      expect(calls.filter((c) => c[0] === "rm")).toEqual([
        ["rm", "-f", n.container],
        ["rm", "-f", n.proxy],
      ]);
      expect(calls.filter((c) => c[0] === "network" && c[1] === "rm").map((c) => c[2])).toEqual([n.egress, n.internal]);
      expect(existsSync(join(workDir, id))).toBe(false);
    };

    it("Proxy startet nicht", async () => {
      const { provider, workDir, calls, repo } = await setupProvider({
        ids: [ID1],
        handler: (args) => (args[0] === "run" && args.includes(names(ID1).proxy) ? { code: 125, stderr: "docker: Error response from daemon: boom" } : undefined),
      });
      const error = await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW }).then(
        () => undefined,
        (e: unknown) => e as SandboxError,
      );
      expect(error?.code).toBe("create_failed");
      expect(error?.message).toContain("Egress-Proxy starten fehlgeschlagen");
      expect(error?.message).toContain("boom");
      expectCleanup(calls, ID1, workDir);
    });

    it("Proxy wird nicht bereit", async () => {
      const { provider, workDir, calls, repo } = await setupProvider({
        ids: [ID1],
        handler: (args) => (args[0] === "exec" ? { code: 1, stderr: "ECONNREFUSED" } : undefined),
        readiness: { attempts: 3, delayMs: 1 }, // kurz warten statt 30 × 300 ms
      });
      await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW })).rejects.toThrow(/Egress-Proxy nimmt keine Verbindungen an/);
      expect(calls.filter((c) => c[0] === "exec")).toHaveLength(3);
      expectCleanup(calls, ID1, workDir);
    });

    it("Proxy wird nach einigen Versuchen bereit", async () => {
      let tries = 0;
      const { provider, calls, repo } = await setupProvider({
        ids: [ID1],
        handler: (args) => (args[0] === "exec" ? (++tries < 3 ? { code: 1 } : {}) : undefined),
        readiness: { attempts: 5, delayMs: 1 },
      });
      await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW });
      expect(calls.filter((c) => c[0] === "exec")).toHaveLength(3);
    });

    it("Container startet nicht oder beendet sich sofort", async () => {
      const { provider, workDir, calls, repo } = await setupProvider({
        ids: [ID1],
        handler: (args) => {
          if (args[0] === "inspect") return { stdout: "false\n" };
          if (args[0] === "logs") return { stdout: "node: command not found" };
          return undefined;
        },
      });
      await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toThrow(/Container läuft nicht: node: command not found/);
      expect(existsSync(join(workDir, ID1))).toBe(false);
      expect(calls.some((c) => c[0] === "rm")).toBe(true);
    });

    it("Netz kann nicht angelegt werden", async () => {
      const { provider, workDir, calls, repo } = await setupProvider({
        ids: [ID1],
        handler: (args) => (args[0] === "network" && args[1] === "create" ? { code: 1, stderr: "Error: all predefined address pools have been fully subnetted" } : undefined),
      });
      await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toThrow(/fully subnetted/);
      expect(existsSync(join(workDir, ID1))).toBe(false);
      expect(calls.some((c) => c[0] === "run")).toBe(false);
    });

    it("Klonen schlägt fehl: kein Netz, kein Container, kein Ordner", async () => {
      const { provider, workDir, calls } = await setupProvider({ ids: [ID1] });
      await expect(provider.create({ repoUrl: join(tempDir(), "gibt-es-nicht"), branch: "b", networkAllow: ALLOW })).rejects.toMatchObject({ code: "clone_failed" });
      expect(calls.some((c) => c[0] === "network" && c[1] === "create")).toBe(false);
      expect(calls.some((c) => c[0] === "run")).toBe(false);
      expect(existsSync(join(workDir, ID1))).toBe(false);
    });

    it("Fehlermeldungen enthalten keine Zugangsdaten aus der repoUrl", async () => {
      const { provider } = await setupProvider({ ids: [ID1] });
      const error = await provider.create({ repoUrl: "https://x-access-token:ghp_geheim123@127.0.0.1:9/o/r.git", branch: "b", networkAllow: [] }).then(
        () => undefined,
        (e: unknown) => e as SandboxError,
      );
      expect(error?.code).toBe("clone_failed"); // nichts hört auf Port 9
      expect(error?.message).not.toContain("ghp_geheim123");
      expect(error?.message).not.toContain("x-access-token");
    });
  });
});

describe("destroy", () => {
  it("entfernt Container, Proxy, beide Netze und den Ordner; idempotent", async () => {
    const { provider, workDir, calls, repo } = await setupProvider({ ids: [ID1] });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW });
    calls.length = 0;
    await provider.destroy(ID1);
    const n = names(ID1);
    expect(calls).toEqual([
      ["rm", "-f", n.container],
      ["rm", "-f", n.proxy],
      ["network", "rm", n.egress],
      ["network", "rm", n.internal],
    ]);
    expect(existsSync(join(workDir, ID1))).toBe(false);
    await expect(provider.destroy(ID1)).resolves.toBeUndefined();
  });

  it("räumt auch ohne vorheriges create auf (nach einem Neustart des Workers)", async () => {
    const { provider, workDir, calls } = await setupProvider();
    mkdirSync(join(workDir, ID2), { recursive: true });
    writeFileSync(join(workDir, ID2, "datei.txt"), "x");
    await provider.destroy(ID2);
    expect(calls).toHaveLength(4);
    expect(existsSync(join(workDir, ID2))).toBe(false);
  });

  it('"No such container/network" ist kein Fehler', async () => {
    const { provider } = await setupProvider({
      handler: (args) => (args[0] === "rm" || args[0] === "network" ? { code: 1, stderr: `Error response from daemon: No such ${args[0] === "rm" ? "container" : "network"}: x` } : undefined),
    });
    await expect(provider.destroy(ID1)).resolves.toBeUndefined();
  });

  it("andere Fehler werden gemeldet, die übrigen Schritte laufen trotzdem", async () => {
    const { provider, workDir, calls, repo } = await setupProvider({
      ids: [ID1],
      handler: (args) => (args[0] === "rm" && args[2] === names(ID1).container ? { code: 1, stderr: "Error: permission denied" } : undefined),
    });
    // Bei create ist `rm` nicht dabei; es schlägt nur beim Aufräumen fehl.
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW });
    calls.length = 0;
    const error = await provider.destroy(ID1).then(
      () => undefined,
      (e: unknown) => e as SandboxError,
    );
    expect(error?.code).toBe("destroy_failed");
    expect(error?.message).toContain("permission denied");
    expect(calls).toHaveLength(4); // trotzdem alles versucht
    expect(existsSync(join(workDir, ID1))).toBe(false);
  });

  it("cleanupInContainer always: leert den Ordner zuerst in einem Container (ohne Netz, ohne Rechte, nur dieser Ordner)", async () => {
    const { provider, workDir, calls } = await setupProvider({ config: { cleanupInContainer: "always" } });
    mkdirSync(join(workDir, ID2, "node_modules"), { recursive: true });
    await provider.destroy(ID2);
    expect(calls).toHaveLength(5);
    const run = calls[4] ?? [];
    expect(run.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(run).toContain("none");
    expect(run.join(" ")).toContain("--cap-drop ALL");
    expect(run).toContain(`type=bind,source=${join(workDir, ID2)},target=/cleanup`);
    expect(run.slice(-7)).toEqual(["--entrypoint", "find", "quine-sandbox:latest", "/cleanup", "-mindepth", "1", "-delete"]);
    expect(existsSync(join(workDir, ID2))).toBe(false);
  });

  it("cleanupInContainer always: kein Container, wenn der Ordner fehlt; Fehler des Containers sind kein Abbruch", async () => {
    const quiet = await setupProvider({ config: { cleanupInContainer: "always" } });
    await quiet.provider.destroy(ID1);
    expect(quiet.calls).toHaveLength(4);

    const failing = await setupProvider({
      config: { cleanupInContainer: "always" },
      handler: (args) => (args[0] === "run" ? { code: 125, stderr: "Unable to find image" } : undefined),
    });
    mkdirSync(join(failing.workDir, ID2), { recursive: true });
    await expect(failing.provider.destroy(ID2)).resolves.toBeUndefined();
    expect(existsSync(join(failing.workDir, ID2))).toBe(false);
    expect(failing.logLines.some((l) => l.startsWith("warn Sandbox-Ordner im Container nicht geleert"))).toBe(true);
  });

  it("cleanupInContainer never: kein Container", async () => {
    const { provider, workDir, calls } = await setupProvider({ config: { cleanupInContainer: "never" } });
    mkdirSync(join(workDir, ID2), { recursive: true });
    await provider.destroy(ID2);
    expect(calls).toHaveLength(4);
  });

  it.each(["../etc", "..", "a/b", "", "x".repeat(36), "01938A00-0000-7000-8000-000000000001"])("ungültige ID %j: abgelehnt, nichts wird gelöscht", async (id) => {
    const { provider, workDir, calls } = await setupProvider();
    mkdirSync(join(workDir, "wichtig"), { recursive: true });
    await expect(provider.destroy(id)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toEqual([]);
    expect(existsSync(join(workDir, "wichtig"))).toBe(true);
  });
});

describe("exec", () => {
  async function created(handler?: Parameters<typeof setupProvider>[0] extends infer O ? (O extends { handler?: infer H } ? H : never) : never, config = {}) {
    const s = await setupProvider({ ids: [ID1], ...(handler ? { handler } : {}), config });
    const ws = await s.provider.create({ repoUrl: s.repo, branch: "b", networkAllow: [] });
    s.calls.length = 0;
    return { ...s, ws };
  }

  it("führt den Befehl ohne Shell im Klon aus und gibt Code, stdout und stderr zurück", async () => {
    const { ws, calls } = await created((args) => (args[0] === "exec" ? { code: 3, stdout: "aus", stderr: "fehler" } : undefined));
    const result = await ws.exec(["git", "status", "--porcelain"], { timeoutMs: 1500 });
    expect(result).toEqual({ code: 3, stdout: "aus", stderr: "fehler" });
    expect(calls).toEqual([["exec", "-w", "/workspace", names(ID1).container, "timeout", "-k", "5", "2", "git", "status", "--porcelain"]]);
  });

  it("Standard-Zeitlimit aus der Konfiguration", async () => {
    const { ws, calls } = await created(undefined, { defaultTimeoutMs: 90_000 });
    await ws.exec(["true"]);
    expect(calls[0]?.[7]).toBe("90");
  });

  it("Zeitüberschreitung: Code 124 mit Hinweis, auch wenn nur der Client abgebrochen wurde", async () => {
    const inContainer = await created((args) => (args[0] === "exec" ? { code: 124, stdout: "teil", stderr: "" } : undefined));
    const r1 = await inContainer.ws.exec(["sleep", "99"], { timeoutMs: 1000 });
    expect(r1.code).toBe(124);
    expect(r1.stdout).toBe("teil");
    expect(r1.stderr).toContain("Zeitlimit von 1000 ms überschritten");

    const clientSide = await created((args) => (args[0] === "exec" ? { code: 124, timedOut: true } : undefined));
    expect((await clientSide.ws.exec(["sleep", "99"], { timeoutMs: 1000 })).code).toBe(124);

    const killed = await created((args) => (args[0] === "exec" ? { code: 137 } : undefined));
    expect((await killed.ws.exec(["sleep", "99"], { timeoutMs: 1000 })).code).toBe(124); // timeout -k hat hart beendet
  });

  it("Argumente werden nie verändert (keine Shell-Auswertung)", async () => {
    const { ws, calls } = await created();
    const cmd = ["sh", "-c", "echo $HOME && echo 'x y'", "; echo gefaehrlich", "$(id)"];
    await ws.exec(cmd);
    expect(calls[0]?.slice(8)).toEqual(cmd);
  });

  it.each([[[]], [[""]], [["a\u0000b"]], [[1 as unknown as string]], ["kein-array" as unknown as string[]]])("ungültiger Befehl %j", async (cmd) => {
    const { ws, calls } = await created();
    await expect(ws.exec(cmd)).rejects.toMatchObject({ code: "invalid_input" });
    expect(calls).toEqual([]);
  });

  it("ungültiges Zeitlimit", async () => {
    const { ws } = await created();
    for (const timeoutMs of [0, -5, Number.NaN]) await expect(ws.exec(["true"], { timeoutMs })).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("nach destroy: destroyed", async () => {
    const { ws, provider } = await created();
    await provider.destroy(ws.id);
    await expect(ws.exec(["true"])).rejects.toMatchObject({ code: "destroyed" });
  });

  it("fehlendes docker: docker_unavailable", async () => {
    const { ws } = await created((args) => (args[0] === "exec" ? { code: 127, stderr: "Programm nicht gefunden: docker" } : undefined));
    await expect(ws.exec(["true"])).rejects.toMatchObject({ code: "docker_unavailable" });
  });
});

describe("list", () => {
  it("IDs aus Docker-Labels und Ordnern, sortiert, ohne Doppelte", async () => {
    const { provider, workDir } = await setupProvider({
      handler: (args) => (args[0] === "ps" ? { stdout: `${ID2}\n${ID1}\n${ID1}\n\n` } : undefined),
    });
    mkdirSync(join(workDir, ID1), { recursive: true });
    mkdirSync(join(workDir, "01938a00-0000-7000-8000-000000000003"), { recursive: true });
    mkdirSync(join(workDir, "fremder-ordner"), { recursive: true });
    expect(await provider.list()).toEqual([ID1, ID2, "01938a00-0000-7000-8000-000000000003"]);
  });

  it("ohne Docker und ohne Arbeitsordner: leer", async () => {
    const { provider } = await setupProvider({ handler: (args) => (args[0] === "ps" ? { code: 1 } : undefined) });
    expect(await provider.list()).toEqual([]);
  });
});

describe("Konfiguration", () => {
  it("resolveConfig füllt Standardwerte auf", () => {
    const c = resolveConfig({ workDir: "x" });
    expect(c).toMatchObject({ workDir: "x", image: "quine-sandbox:latest", readOnlyRootfs: true, allowLocalRepos: false, allowedPorts: [80, 443], writableMountRoots: [], cloneDepth: 0 });
  });

  it("cpus wird auf die CPUs von Docker begrenzt (sonst lehnt docker run ab); docker info nur einmal je Provider", async () => {
    const { provider, calls, repo } = await setupProvider({
      ids: [ID1, ID2],
      config: { cpus: "4" },
      handler: (args) => (args[0] === "info" ? { stdout: "2\n" } : undefined),
    });
    await provider.create({ repoUrl: repo, branch: "quine/a", networkAllow: [] });
    await provider.create({ repoUrl: repo, branch: "quine/b", networkAllow: [] });
    const runs = calls.filter((c) => c[0] === "run" && c.includes("--cpus"));
    expect(runs.map((r) => r[r.indexOf("--cpus") + 1])).toEqual(["2", "2"]);
    expect(calls.filter((c) => c[0] === "info")).toHaveLength(1);
  });

  it("clampCpus: begrenzt nur nach oben; unbekannte Zahl oder ungültiger Wert bleiben unverändert", () => {
    expect(clampCpus("4", 2)).toBe("2");
    expect(clampCpus("1.5", 8)).toBe("1.5");
    expect(clampCpus("4", undefined)).toBe("4");
    expect(clampCpus("viel", 2)).toBe("viel");
  });

  it("Standardgrenzen: memory 8g, cpus 4, pidsLimit 4096 (Code und Manifest stimmen überein)", () => {
    const c = resolveConfig({ workDir: "x" });
    expect(c).toMatchObject({ memory: "8g", cpus: "4", pidsLimit: 4096 });
    const manifest = JSON.parse(readFileSync(join(IMAGE_DIR, "..", "quine-plugin.json"), "utf8")) as { configSchema: { properties: Record<string, { default: unknown }> } };
    const p = manifest.configSchema.properties;
    expect([p.memory!.default, p.cpus!.default, p.pidsLimit!.default]).toEqual(["8g", "4", 4096]);
  });

  it("allowedPorts landen im Proxy", async () => {
    const { provider, calls, repo } = await setupProvider({ ids: [ID1], config: { allowedPorts: [443] } });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW });
    expect(named(calls, names(ID1).proxy)).toContain("QUINE_PORTS=443");
  });

  it("Grenzen landen im Container", async () => {
    const { provider, calls, repo } = await setupProvider({ ids: [ID1], config: { memory: "1g", cpus: "0.5", pidsLimit: 64, readOnlyRootfs: false } });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    const run = named(calls, names(ID1).container) as string[];
    expect(run[run.indexOf("--memory") + 1]).toBe("1g");
    expect(run[run.indexOf("--cpus") + 1]).toBe("0.5");
    expect(run[run.indexOf("--pids-limit") + 1]).toBe("64");
    expect(run).not.toContain("--read-only");
  });

  it("DockerSandboxProvider ist ein SandboxProvider mit der Kennung docker", () => {
    const p = new DockerSandboxProvider(resolveConfig({}), { runner: fakeDocker().runner });
    expect(p.id).toBe("docker");
    void makeRepo;
  });
});

describe("Image-Stand", () => {
  const inspectWith = (label: string, state: { built: boolean }): ((args: string[]) => { code?: number; stdout?: string } | undefined) => (args) => {
    if (args[0] === "image" && args[1] === "inspect") return { code: 0, stdout: state.built ? `${IMAGE_REVISION}\n` : `${label}\n` };
    if (args[0] === "build") {
      state.built = true;
      return {};
    }
    return undefined;
  };

  it("ein altes Image ohne Kennzeichnung (ohne Chromium) gilt als veraltet und wird neu gebaut", async () => {
    const { provider, calls, repo } = await setupProvider({ ids: [ID1], handler: inspectWith("", { built: false }) });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: ALLOW });
    expect(calls.filter((c) => c[0] === "build")).toEqual([["build", "--tag", "quine-sandbox:latest", IMAGE_DIR]]);
    const inspect = calls.find((c) => c[0] === "image" && c[1] === "inspect") as string[];
    expect(inspect.join(" ")).toContain("quine.image.version");
  });

  it("ein Image mit anderer Version wird neu gebaut, mit aktueller Version nicht", async () => {
    const old = await setupProvider({ ids: [ID1], handler: inspectWith("1", { built: false }) });
    await old.provider.create({ repoUrl: old.repo, branch: "b", networkAllow: ALLOW });
    expect(old.calls.filter((c) => c[0] === "build")).toHaveLength(1);
    const current = await setupProvider({ ids: [ID1], handler: inspectWith(IMAGE_REVISION, { built: false }) });
    await current.provider.create({ repoUrl: current.repo, branch: "b", networkAllow: ALLOW });
    expect(current.calls.filter((c) => c[0] === "build")).toHaveLength(0);
  });
});

describe("Rückfall beim Image-Bau", () => {
  const BUILD_OUT = '#0 building with "default" instance\n#5 ERROR: failed to compute cache key: "/selftest.sh": not found';
  const failing = (label: string | undefined) => (args: string[]) => {
    if (args[0] === "image" && args[1] === "inspect") return label === undefined ? { code: 1, stderr: "Error: No such image" } : { code: 0, stdout: `${label}\n` };
    if (args[0] === "build") return { code: 1, stdout: "https://tok@host/x ok", stderr: BUILD_OUT };
    return undefined;
  };

  it("veraltetes Image + Baufehler: create gelingt mit Warnung, Container startet", async () => {
    const { provider, calls, repo, logLines } = await setupProvider({ ids: [ID1], handler: failing("1") });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    expect(calls.some((c) => c[0] === "run")).toBe(true);
    expect(logLines.some((l) => l.startsWith("warn Neubau fehlgeschlagen, arbeite mit vorhandenem Image weiter"))).toBe(true);
    const full = logLines.find((l) => l.startsWith("warn Bau des Sandbox-Images fehlgeschlagen")) as string;
    expect(full).toContain("building with");
    expect(full).not.toContain("tok@");
  });

  it("Sperrzeit: innerhalb von 30 min baut das nächste create nicht (Warnung einmal), danach wieder", async () => {
    let t = 1_000_000;
    const { provider, calls, repo, logLines } = await setupProvider({ ids: [ID1, ID2, "00000000-0000-7000-8000-000000000003"], handler: failing("1"), now: () => t });
    const builds = () => calls.filter((c) => c[0] === "build").length;
    const warns = () => logLines.filter((l) => l.startsWith("warn Neubau fehlgeschlagen")).length;
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    expect([builds(), warns()]).toEqual([1, 1]);
    t += REBUILD_BACKOFF_MS - 1;
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    expect([builds(), warns()]).toEqual([1, 1]);
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(2);
    t += 1;
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    expect([builds(), warns()]).toEqual([2, 2]);
  });

  it("fehlendes Image + Baufehler: image_failed mit dem Ende der Ausgabe, nichts bleibt zurück", async () => {
    const { provider, workDir, repo, calls } = await setupProvider({ ids: [ID1], handler: failing(undefined) });
    await expect(provider.create({ repoUrl: repo, branch: "b", networkAllow: [] })).rejects.toMatchObject({ code: "image_failed", message: expect.stringContaining("selftest.sh") });
    expect(existsSync(join(workDir, ID1))).toBe(false);
    expect(calls.some((c) => c[0] === "run")).toBe(false);
  });

  it("erfolgreicher Bau: volle Ausgabe im Log (info)", async () => {
    let built = false;
    const { provider, repo, logLines } = await setupProvider({
      ids: [ID1],
      handler: (args) => {
        if (args[0] === "image" && args[1] === "inspect") return { code: built ? 0 : 1 };
        if (args[0] === "build") {
          built = true;
          return { stdout: "Step 1 ok https://tok@host/x" };
        }
        return undefined;
      },
    });
    await provider.create({ repoUrl: repo, branch: "b", networkAllow: [] });
    const line = logLines.find((l) => l.startsWith("info Sandbox-Image gebaut")) as string;
    expect(line).toContain("Step 1 ok");
    expect(line).not.toContain("tok@");
  });
});

describe("pruneOldImages", () => {
  const imageHandler = (labels: Record<string, string>, used: string[] = []) => (args: string[]) => {
    if (args[0] === "image" && args[1] === "ls") return { stdout: `${Object.keys(labels).join("\n")}\n` };
    if (args[0] === "image" && args[1] === "inspect") return { stdout: `${labels[args[args.length - 1] as string] ?? ""}\n` };
    if (args[0] === "ps") return { stdout: used.includes((args.find((a) => a.startsWith("ancestor=")) ?? "").slice(9)) ? "abc\n" : "" };
    return undefined;
  };

  it("entfernt nur veraltete, ungenutzte Images mit Label, ohne -f", async () => {
    const old = String(Number(IMAGE_REVISION) - 1);
    const { provider, calls } = await setupProvider({ handler: imageHandler({ "sha256:alt": old, "sha256:aktuell": IMAGE_REVISION, "sha256:benutzt": old, "sha256:fremd": "" }, ["sha256:benutzt"]) });
    expect(await provider.pruneOldImages()).toEqual(["sha256:alt"]);
    const removals = calls.filter((c) => c[0] === "image" && c[1] === "rm");
    expect(removals).toEqual([["image", "rm", "sha256:alt"]]);
    expect(removals.flat()).not.toContain("-f");
  });

  it("scheitert docker, wird nichts entfernt", async () => {
    const { provider, calls } = await setupProvider({ handler: (a) => (a[0] === "image" && a[1] === "ls" ? { code: 1 } : undefined) });
    expect(await provider.pruneOldImages()).toEqual([]);
    expect(calls.some((c) => c[1] === "rm")).toBe(false);
  });
});

describe("diskUsage", () => {
  it("misst Arbeitsordner und Docker-Datenordner; fehlende Orte fehlen", async () => {
    const root = tempDir("quine-sbx-root-");
    const { provider, workDir } = await setupProvider({ handler: (a) => (a[0] === "info" ? { stdout: `${root}\n` } : undefined) });
    const withFake = new DockerSandboxProvider(resolveConfig({ workDir }), {
      runner: async () => ({ code: 0, stdout: `${root}\n`, stderr: "", timedOut: false }),
      statfs: async (p) => (p === root ? { bsize: 10, blocks: 100, bavail: 25 } : { bsize: 10, blocks: 200, bavail: 100 }),
    });
    const usage = await withFake.diskUsage();
    expect(usage.map((u) => [u.label, u.freeBytes, u.totalBytes])).toEqual([["data", 1000, 2000], ["docker", 250, 1000]]);
    void provider;
  });

  it("Fehler von docker info oder statfs lassen den Ort weg, ohne zu werfen", async () => {
    const { workDir } = await setupProvider();
    const p = new DockerSandboxProvider(resolveConfig({ workDir }), {
      runner: async () => ({ code: 1, stdout: "", stderr: "x", timedOut: false }),
      statfs: async () => {
        throw new Error("kaputt");
      },
    });
    expect(await p.diskUsage()).toEqual([]);
  });
});
