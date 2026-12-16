import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Logger, Project } from "@quine/plugin-sdk";
import { PermissionDeniedError } from "@quine/core";
import { createApp } from "../src/app.js";
import { silentLogger } from "../src/log.js";
import { startQuine, type Quine } from "../src/quine.js";
import { tempDir } from "./helpers.js";

const allFixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "plugins");
function expectedPlugins(): string[] {
  const file = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "startup-plugins.txt");
  return readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l !== "");
}

// Das Fake-Auth-Plugin braucht ein Storage-Plugin mit auth (das Fake-Storage hat keins): Diese Tests laden es nicht, auth.test.ts schon.
const fixtures = mkdtempSync(join(tmpdir(), "quine-startup-fixtures-"));
cpSync(allFixtures, fixtures, { recursive: true, filter: (src) => !src.includes("auth-fake") });
afterAll(() => rmSync(fixtures, { recursive: true, force: true }));
const SECRET = "geheimer-wert-12345";

interface FakeSeen {
  config: Record<string, unknown>;
  migrated: number;
  closed: number;
}
const fakeSeen = (): FakeSeen => (globalThis as { __quineFakeStorage?: FakeSeen }).__quineFakeStorage as FakeSeen;

/** Logger, der alles mitschreibt, um zu prüfen, dass Secrets nie darin landen. */
function capturingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const add = (level: string) => (msg: string, data?: unknown) => lines.push(`${level} ${msg} ${data === undefined ? "" : JSON.stringify(data)}`);
  return { lines, logger: { debug: add("debug"), info: add("info"), warn: add("warn"), error: add("error") } };
}

describe("Start mit dem echten Storage-Plugin", () => {
  it("legt den Datenordner an und öffnet <QUINE_DATA_DIR>/quine.db; Daten überleben einen Neustart", async () => {
    const dataDir = join(tempDir(), "noch", "nicht", "da");
    const options = { env: { QUINE_DATA_DIR: dataDir }, logger: silentLogger, pluginLogger: () => silentLogger };

    const first = await startQuine(options);
    expect(first.config.dataDir).toBe(dataDir);
    expect(first.config.dbPath).toBe(join(dataDir, "quine.db"));
    expect(existsSync(join(dataDir, "quine.db"))).toBe(true);
    expect(first.host.get("@quine/plugin-storage-sqlite")?.config).toEqual({ path: join(dataDir, "quine.db") });
    const res = await createApp(first).request("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "bleibt", repoUrl: "https://github.com/acme/widgets", scmPlugin: "@quine/plugin-scm-github" }),
    });
    const project = (await res.json()) as Project;
    expect(res.status).toBe(201);
    await first.close();

    const second = await startQuine(options);
    try {
      expect(await second.storage.projects.get(project.id)).toEqual(project);
    } finally {
      await second.close();
    }
  });

  it("der Server ist der einzige Schreiber: Plugin-Host und Dienste teilen sich genau einen Provider", async () => {
    const dataDir = tempDir();
    const quine = await startQuine({ env: { QUINE_DATA_DIR: dataDir }, logger: silentLogger, pluginLogger: () => silentLogger });
    try {
      expect(quine.host.list("storage")).toHaveLength(1);
      expect(quine.host.list("storage")[0]?.instance).toBe(quine.storage);
    } finally {
      await quine.close();
    }
  });
});

describe("Start mit Test-Plugins", () => {
  async function start(env: Record<string, string> = {}, dataDir = tempDir()) {
    const log = capturingLogger();
    const quine = await startQuine({
      env: { QUINE_DATA_DIR: dataDir, QUINE_PLUGINS_DIR: fixtures, ...env },
      logger: log.logger,
      pluginLogger: () => log.logger,
    });
    return { quine, dataDir, log };
  }

  it("lädt das Storage-Plugin mit absolutem path aus dem Datenordner (plugins.json kann ihn nicht überschreiben) und ruft migrate() auf", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ "@quine/plugin-storage-sqlite": { path: "/irgendwo/anders.db" } }));
    const { quine } = await start({}, dataDir);
    expect(fakeSeen().config).toEqual({ path: join(dataDir, "quine.db") });
    expect(fakeSeen().migrated).toBe(1);
    await quine.close();
    expect(fakeSeen().closed).toBe(1);
  });

  it("liest plugins.json beim Start: Konfiguration kommt im Plugin an, unbekannte Namen werden gewarnt", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ "@quine/plugin-needs-secret": { greeting: "moin" }, "@quine/gibt-es-nicht": {} }));
    const { quine, log } = await start({}, dataDir);
    expect(quine.host.get("@quine/plugin-needs-secret")?.config).toEqual({ greeting: "moin" });
    expect(log.lines.some((l) => l.startsWith("warn") && l.includes("unbekanntes Plugin") && l.includes("@quine/gibt-es-nicht"))).toBe(true);
  });

  it("listet Plugins samt Ladefehlern; weitere Storage-Plugins werden übersprungen, nicht geladen", async () => {
    const { quine } = await start();
    const list = quine.plugins.list();
    const by = Object.fromEntries(list.map((p) => [p.name, p]));
    expect(by["@quine/plugin-storage-sqlite"]).toMatchObject({ status: "loaded", extensionPoint: "storage" });
    expect(by["@quine/plugin-needs-secret"]).toMatchObject({ status: "loaded", extensionPoint: "notifier" });
    expect(by["@quine/plugin-storage-other"]).toMatchObject({ status: "skipped" });
    expect(by["@quine/plugin-throws"]).toMatchObject({ status: "failed", error: { code: "plugin_load_failed", message: expect.stringContaining("Absicht") } });
    expect(by["invalid"]).toMatchObject({ status: "failed", error: { code: "manifest_invalid" } });
    expect(by["@quine/plugin-scm-fake"]).toMatchObject({ status: "loaded", extensionPoint: "scm" });
    expect(by["@quine/plugin-tracker-fake"]).toMatchObject({ status: "loaded", extensionPoint: "tracker" });
    expect(by["@quine/plugin-chat-fake"]).toMatchObject({ status: "loaded", extensionPoint: "trigger" });
    expect(by["@quine/plugin-chat-fake-matrix"]).toMatchObject({ status: "loaded", extensionPoint: "trigger" });
    expect(by["@quine/plugin-scm-gitea"]).toMatchObject({ status: "loaded" }); // Attrappe für den Verbindungstest (fixtures/plugins/gitea-check)
    expect(by["@quine/plugin-analyzer-fake"]).toMatchObject({ status: "loaded", extensionPoint: "analyzer" });
    // Wer eine Fixture unter test/fixtures/plugins/ ergänzt, trägt den Namen in test/fixtures/startup-plugins.txt ein.
    expect(list.map((p) => p.name).sort()).toEqual(expectedPlugins());
  });

  it("Secrets: Umgebung und <QUINE_DATA_DIR>/.env, nur freigegebene, nie in Logs oder API", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, ".env"), `# Kommentar\nTEST_SECRET="${SECRET}"\nOTHER_SECRET=nicht-freigegeben\nQUINE_WORKER_TOKEN=token-aus-datei\n`);
    const { quine, log } = await start({}, dataDir);

    const ctx = (quine.host.get("@quine/plugin-needs-secret")?.instance as { ctx: { secrets(name: string): Promise<string | undefined> } }).ctx;
    await expect(ctx.secrets("TEST_SECRET")).resolves.toBe(SECRET);
    await expect(ctx.secrets("OTHER_SECRET")).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(quine.config.workerToken).toBe("token-aus-datei");

    const app = createApp(quine);
    const responses = await Promise.all(
      ["/api/plugins", "/api/plugins/@quine/plugin-needs-secret/config", "/health", "/api/plugins/@quine/plugin-storage-sqlite/config"].map(async (path) => (await app.request(path)).text()),
    );
    for (const text of responses) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("nicht-freigegeben");
      expect(text).not.toContain("token-aus-datei");
    }
    // Die Web-UI sieht, ob ein Secret gesetzt ist (nur Name und gesetzt/nicht), und das Schema für das Formular.
    const listed = (await (await app.request("/api/plugins")).json()) as { name: string; secrets?: { name: string; set: boolean }[]; configSchema?: unknown }[];
    const needs = listed.find((p) => p.name === "@quine/plugin-needs-secret");
    expect(needs?.secrets).toEqual([{ name: "TEST_SECRET", set: true }]);
    expect(needs?.configSchema).toMatchObject({ type: "object", properties: { greeting: { type: "string" } } });
    expect(JSON.stringify(quine.config)).toContain("token-aus-datei"); // das Token ist Konfiguration des Servers …
    expect(log.lines.join("\n")).not.toContain(SECRET); // … aber Secrets stehen in keinem Log
    expect(log.lines.join("\n")).not.toContain("token-aus-datei");
    expect(log.lines.join("\n")).not.toContain("nicht-freigegeben");
  });

  it("echte Umgebungsvariablen haben Vorrang vor der .env-Datei", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, ".env"), "TEST_SECRET=aus-datei\n");
    const { quine } = await start({ TEST_SECRET: "aus-umgebung" }, dataDir);
    const ctx = (quine.host.get("@quine/plugin-needs-secret")?.instance as { ctx: { secrets(name: string): Promise<string | undefined> } }).ctx;
    await expect(ctx.secrets("TEST_SECRET")).resolves.toBe("aus-umgebung");
  });

  it("Plugin-Konfiguration setzen: validiert, in plugins.json gespeichert, gilt nach dem Neustart", async () => {
    const dataDir = tempDir();
    const { quine } = await start({}, dataDir);
    const app = createApp(quine);
    const put = (body: unknown) =>
      app.request("/api/plugins/@quine/plugin-needs-secret/config", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    const before = (await (await app.request("/api/plugins/@quine/plugin-needs-secret/config")).json()) as Record<string, unknown>;
    expect(before).toEqual({ name: "@quine/plugin-needs-secret", config: { greeting: "hallo" }, active: { greeting: "hallo" }, restartRequired: false });

    const bad = await put({ greeting: 5 });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { code: string } }).error.code).toBe("config_invalid");
    expect(existsSync(join(dataDir, "plugins.json"))).toBe(false); // abgelehnt = nichts geschrieben

    const ok = await put({ greeting: "servus" });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ name: "@quine/plugin-needs-secret", config: { greeting: "servus" }, active: { greeting: "hallo" }, restartRequired: true });
    expect(JSON.parse(readFileSync(join(dataDir, "plugins.json"), "utf8"))).toEqual({ "@quine/plugin-needs-secret": { greeting: "servus" } });

    const again = await start({}, dataDir);
    expect(again.quine.host.get("@quine/plugin-needs-secret")?.config).toEqual({ greeting: "servus" });
  });
});

describe("Startfehler", () => {
  const base = (env: Record<string, string>) => startQuine({ env, logger: silentLogger, pluginLogger: () => silentLogger });

  it("kein Storage-Plugin gefunden", async () => {
    const empty = tempDir();
    await expect(base({ QUINE_DATA_DIR: tempDir(), QUINE_PLUGINS_DIR: empty })).rejects.toThrow(/Storage-Plugin @quine\/plugin-storage-sqlite nicht gefunden/);
  });

  it("Storage-Plugin lässt sich nicht laden", async () => {
    await expect(
      base({ QUINE_DATA_DIR: tempDir(), QUINE_PLUGINS_DIR: fixtures, QUINE_STORAGE_PLUGIN: "@quine/plugin-storage-other" }),
    ).rejects.toThrow(/konnte nicht geladen werden.*darf nie geladen werden/);
  });

  it("kaputte plugins.json bricht den Start ab, statt still Standardwerte zu nehmen", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "plugins.json"), "{kaputt");
    await expect(base({ QUINE_DATA_DIR: dataDir, QUINE_PLUGINS_DIR: fixtures })).rejects.toThrow(/plugins\.json ist kein gültiges JSON/);
    writeFileSync(join(dataDir, "plugins.json"), "[]");
    await expect(base({ QUINE_DATA_DIR: dataDir, QUINE_PLUGINS_DIR: fixtures })).rejects.toThrow(/erwartet ein Objekt/);
  });

  it("ungültige Zahl in der Umgebung", async () => {
    await expect(base({ QUINE_DATA_DIR: tempDir(), QUINE_PORT: "abc" })).rejects.toThrow(/QUINE_PORT/);
    await expect(base({ QUINE_DATA_DIR: tempDir(), QUINE_MAX_ATTEMPTS: "0" })).rejects.toThrow(/QUINE_MAX_ATTEMPTS/);
  });
});

export type { Quine };
