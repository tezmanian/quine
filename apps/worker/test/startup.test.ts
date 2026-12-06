import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { StartupError, prepareWorker, loadWorkerConfig } from "../src/index.js";
import { silentLogger } from "../src/log.js";
import { TOKEN, createStack, fixtures, resetFakes, tempDir, trapsLoaded } from "./stack.js";

const baseEnv = (dir: string): Record<string, string> => ({
  QUINE_SERVER_URL: "http://127.0.0.1:9",
  QUINE_WORKER_TOKEN: TOKEN,
  QUINE_DATA_DIR: dir,
  QUINE_PLUGINS_DIR: fixtures,
  QUINE_AGENT_PLUGIN: "@quine/plugin-agent-fake",
  QUINE_SANDBOX_PLUGIN: "@quine/plugin-sandbox-fake",
  QUINE_SCM_PLUGIN: "@quine/plugin-scm-fake",
});
const prep = (env: Record<string, string>) => prepareWorker({ env, logger: silentLogger, pluginLogger: () => silentLogger });

describe("Start: nur Agent- und Sandbox-Plugin", () => {
  it("lädt Fallen-Plugins (storage, notifier, anderer Agent) nicht und nennt sie unter skipped", async () => {
    resetFakes();
    const p = await prep(baseEnv(tempDir()));
    expect(trapsLoaded()).toEqual([]);
    expect(p.skipped.length).toBeGreaterThanOrEqual(3);
    expect(p.skipped).not.toContain("@quine/plugin-agent-fake");
    expect(p.skipped).not.toContain("@quine/plugin-sandbox-fake");
  });

  it("falsche Erweiterungsart und unbekanntes Plugin sind Startfehler", async () => {
    resetFakes();
    await expect(prep({ ...baseEnv(tempDir()), QUINE_AGENT_PLUGIN: "@quine/plugin-sandbox-fake" })).rejects.toThrow(StartupError);
    await expect(prep({ ...baseEnv(tempDir()), QUINE_SANDBOX_PLUGIN: "@quine/plugin-gibt-es-nicht" })).rejects.toThrow(/nicht gefunden/);
  });

  it("networkAllow kommt aus den Berechtigungen des Agent-Plugins, QUINE_NETWORK_EXTRA kommt dazu", async () => {
    resetFakes();
    expect((await prep(baseEnv(tempDir()))).networkAllow).toEqual(["api.example.test"]);
    resetFakes();
    const withExtra = await prep({ ...baseEnv(tempDir()), QUINE_NETWORK_EXTRA: "registry.example.test, api.example.test" });
    expect(withExtra.networkAllow).toEqual(["api.example.test", "registry.example.test"]);
  });

  it("detect() nicht einsatzbereit: Start scheitert mit klarer Meldung", async () => {
    resetFakes({ detect: async () => ({ installed: false, auth: "none" }) });
    await expect(prep(baseEnv(tempDir()))).rejects.toThrow(/nicht einsatzbereit/);
  });

  it("worker-plugins.json: Konfiguration der Plugins; Sandbox bekommt workDir und localRepoRoots mit dem Prüf-Ordner", async () => {
    const s = await createStack({ pluginConfigs: { "@quine/plugin-agent-fake": { imageVersion: "2.1.330" }, "@quine/plugin-sandbox-fake": { marker: "x", localRepoRoots: ["/a"] } } });
    const cfg = s.sandbox.config as { workDir: string; localRepoRoots: string[]; marker: string };
    expect(cfg.marker).toBe("x");
    expect(cfg.workDir).toBe(s.prepared.config.sandboxWorkDir);
    expect(cfg.localRepoRoots).toEqual(["/a", s.prepared.config.probeDir]);
  });

  it("worker-plugins.json mit Unsinn ist ein Startfehler", async () => {
    resetFakes();
    const dir = tempDir();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "worker-plugins.json"), "{kaputt");
    await expect(prep(baseEnv(dir))).rejects.toThrow(/kein gültiges JSON/);
    writeFileSync(join(dir, "worker-plugins.json"), JSON.stringify({ x: 3 }));
    await expect(prep(baseEnv(dir))).rejects.toThrow(/muss ein Objekt sein/);
  });
});

describe("Start: verwaiste Sandboxes", () => {
  it("entfernt alle, die list() meldet; eine, die sich nicht entfernen lässt, stoppt den Start nicht", async () => {
    resetFakes({}, { orphans: ["a", "b", "c"], destroyFails: ["b"] });
    const p = await prep(baseEnv(tempDir()));
    expect(p.removedOrphans).toEqual(["a", "c"]);
  });

  it("QUINE_CLEANUP_ORPHANS=0 lässt sie in Ruhe", async () => {
    const { sandbox } = resetFakes({}, { orphans: ["a"] });
    const p = await prep({ ...baseEnv(tempDir()), QUINE_CLEANUP_ORPHANS: "0" });
    expect(p.removedOrphans).toEqual([]);
    expect(sandbox.destroyed).not.toContain("a");
  });
});

describe("Start: Version der Agent-CLI im Image", () => {
  it("passende Version: die Prüf-Sandbox hat Branch quine/probe und kein Netz, wird entfernt, das Prüf-Repo auch", async () => {
    const { sandbox } = resetFakes();
    const dir = tempDir();
    const p = await prep(baseEnv(dir));
    expect(sandbox.created).toHaveLength(1);
    const input = sandbox.created[0]?.input;
    expect(input).toMatchObject({ branch: "quine/probe", networkAllow: [] });
    expect(sandbox.execCalls.map((c) => c.cmd)).toEqual([["claude", "--version"]]);
    expect(sandbox.destroyed).toEqual([sandbox.created[0]?.id]);
    const probe = p.config.probeDir;
    expect(existsSync(probe) ? readdirSync(probe).filter((n) => n.startsWith("repo-")) : []).toEqual([]);
  });

  it("andere Version: der Worker startet nicht, die Meldung nennt beide Versionen; Sandbox ist trotzdem entfernt", async () => {
    const { sandbox } = resetFakes({}, { claudeVersion: "2.0.1" });
    await expect(prep(baseEnv(tempDir()))).rejects.toThrow(/2\.0\.1.*2\.1\.330|2\.1\.330.*2\.0\.1/s);
    expect(sandbox.destroyed).toHaveLength(1);
  });

  it("claude fehlt im Image (Befehl scheitert): Startfehler", async () => {
    resetFakes({}, { exec: () => ({ code: 127, stdout: "", stderr: "claude: not found" }) });
    await expect(prep(baseEnv(tempDir()))).rejects.toThrow(StartupError);
  });

  it("Sandbox für die Prüfung nicht anlegbar: Startfehler", async () => {
    resetFakes({}, { createError: "Docker nicht erreichbar" });
    await expect(prep(baseEnv(tempDir()))).rejects.toThrow(/Docker nicht erreichbar/);
  });

  it("QUINE_CHECK_IMAGE_VERSION=0 überspringt die Prüfung", async () => {
    const { sandbox } = resetFakes({}, { claudeVersion: "0.0.1" });
    await prep({ ...baseEnv(tempDir()), QUINE_CHECK_IMAGE_VERSION: "0" });
    expect(sandbox.created).toEqual([]);
  });
});

describe("Konfiguration", () => {
  it("ohne Server-URL oder Token gibt es eine Meldung, die sagt, was zu setzen ist", () => {
    const dir = tempDir();
    expect(() => loadWorkerConfig({ QUINE_DATA_DIR: dir, QUINE_WORKER_TOKEN: "t" })).toThrow(/QUINE_SERVER_URL/);
    expect(() => loadWorkerConfig({ QUINE_DATA_DIR: dir, QUINE_SERVER_URL: "http://x" })).toThrow(/QUINE_WORKER_TOKEN/);
    expect(() => loadWorkerConfig({ QUINE_DATA_DIR: dir, QUINE_SERVER_URL: "ftp://x", QUINE_WORKER_TOKEN: "t" })).toThrow(/http/);
  });

  it("Standard-Datenordner: data/ im Hauptverzeichnis des Repos, nicht im Arbeitsverzeichnis (Runde 9)", () => {
    const cwd = process.cwd();
    const elsewhere = tempDir();
    process.chdir(elsewhere);
    try {
      const { config } = loadWorkerConfig({ QUINE_SERVER_URL: "http://x", QUINE_WORKER_TOKEN: "t" });
      expect(config.dataDir).toBe(resolve(import.meta.dirname, "..", "..", "..", "data"));
      expect(config.dataDir).not.toContain(elsewhere);
    } finally {
      process.chdir(cwd);
    }
  });

  it("Standardwerte, Zahlen und die .env im Datenordner (echte Variablen haben Vorrang)", async () => {
    const dir = tempDir();
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, ".env"), "CLAUDE_CODE_OAUTH_TOKEN=aus-datei\nQUINE_WORKER_TOKEN=aus-datei\n");
    const { config, env } = loadWorkerConfig({ QUINE_DATA_DIR: dir, QUINE_SERVER_URL: "http://x:1", QUINE_WORKER_TOKEN: "echt", QUINE_WORKER_CONCURRENCY: "3" });
    expect(config.concurrency).toBe(3);
    expect(config.workerToken).toBe("echt");
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("aus-datei");
    expect(config.cleanupOrphans).toBe(true);
    expect(config.checkImageVersion).toBe(true);
    expect(() => loadWorkerConfig({ QUINE_DATA_DIR: dir, QUINE_SERVER_URL: "http://x", QUINE_WORKER_TOKEN: "t", QUINE_WORKER_CONCURRENCY: "0" })).toThrow(/QUINE_WORKER_CONCURRENCY/);
  });
});

describe("Aufbau: kein Datenbankzugang", () => {
  const root = resolve(import.meta.dirname, "..");
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));

  it("package.json hängt weder an Storage-Plugin noch an SQLite oder Drizzle noch am Server (nur in devDependencies für Tests)", () => {
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    const deps = Object.keys(pkg.dependencies ?? {});
    expect(deps.filter((d) => /storage|sqlite|drizzle|better-sqlite|@quine\/server/.test(d))).toEqual([]);
  });

  it("der Quelltext von src/ importiert nichts davon", () => {
    for (const file of files(join(root, "src")).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(file, "utf8");
      expect(text, file).not.toMatch(/from\s+["'][^"']*(storage|sqlite|drizzle|@quine\/server)[^"']*["']/);
    }
  });
});
