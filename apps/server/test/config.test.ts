import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { isLoopbackHost, loadConfig } from "../src/config.js";
import { parseEnv, readEnvFile } from "../src/dotenv.js";
import { tempDir } from "./helpers.js";

describe("parseEnv", () => {
  it("liest KEY=VALUE, Kommentare, export, Anführungszeichen und CRLF", () => {
    const parsed = parseEnv(
      [
        "# Kommentar",
        "",
        "A=1",
        "  B = zwei  ",
        'C="mit Leerzeichen # kein Kommentar"',
        "D='einfach \\n bleibt'",
        "export E=fünf",
        "F=wert # Kommentar",
        'G="Zeile\\nzwei"',
        "H=",
        "kaputt ohne gleich",
        "1X=ungültiger-name",
      ].join("\r\n"),
    );
    expect(parsed).toEqual({
      A: "1",
      B: "zwei",
      C: "mit Leerzeichen # kein Kommentar",
      D: "einfach \\n bleibt",
      E: "fünf",
      F: "wert",
      G: "Zeile\nzwei",
      H: "",
    });
  });

  it("BOM am Anfang stört nicht; fehlende Datei ergibt leer", () => {
    expect(parseEnv("﻿A=1")).toEqual({ A: "1" });
    expect(readEnvFile(join(tempDir(), "gibt-es-nicht.env"))).toEqual({});
  });
});

describe("loadConfig", () => {
  it("Standard: data/ im Repo-Hauptverzeichnis (nicht im Arbeitsordner), absolut aufgelöst und angelegt", () => {
    const cwd = process.cwd();
    const work = tempDir();
    process.chdir(work);
    try {
      const { config } = loadConfig({});
      expect(config.dataDir).toBe(resolve(__dirname, "..", "..", "..", "data"));
      expect(existsSync(config.dataDir)).toBe(true);
      expect(config.dbPath).toBe(join(config.dataDir, "quine.db"));
      expect(config.pluginsFile).toBe(join(config.dataDir, "plugins.json"));
    } finally {
      process.chdir(cwd);
    }
  });

  it("QUINE_DATA_DIR relativ oder absolut: immer absolut; verschachtelte Ordner werden angelegt", () => {
    const cwd = process.cwd();
    const work = tempDir();
    process.chdir(work);
    try {
      expect(loadConfig({ QUINE_DATA_DIR: "./a/b" }).config.dataDir).toBe(resolve(work, "a", "b"));
      expect(existsSync(join(work, "a", "b"))).toBe(true);
    } finally {
      process.chdir(cwd);
    }
    const abs = join(tempDir(), "x", "y");
    expect(loadConfig({ QUINE_DATA_DIR: abs }).config.dataDir).toBe(abs);
    expect(existsSync(abs)).toBe(true);
  });

  it("Standard-Datenordner: data/ im Hauptverzeichnis des Repos, nicht im Arbeitsverzeichnis (Runde 9)", () => {
    const cwd = process.cwd();
    const elsewhere = tempDir();
    process.chdir(elsewhere);
    try {
      const { config } = loadConfig({});
      expect(config.dataDir).toBe(resolve(__dirname, "..", "..", "..", "data"));
      expect(config.dataDir).not.toContain(elsewhere);
      expect(loadConfig({ QUINE_DATA_DIR: "  " }).config.dataDir).toBe(config.dataDir); // leer zählt als nicht gesetzt
    } finally {
      process.chdir(cwd);
    }
  });

  it("Standardwerte der Einstellungen", () => {
    const { config } = loadConfig({ QUINE_DATA_DIR: tempDir() });
    expect(config).toMatchObject({
      host: "127.0.0.1",
      port: 3001,
      webOrigins: ["http://localhost:3000", "http://127.0.0.1:3000"],
      runLogMaxBytes: 5 * 1024 * 1024,
      intakePollMs: 120_000,
      webPublicUrl: "http://localhost:3000",
      maxAttempts: 3,
      lockMs: 5 * 60_000,
      uiToken: undefined,
      storagePlugin: "@quine/plugin-storage-sqlite",
      workerToken: undefined,
    });
    expect(config.pluginsDir).toBe(resolve(__dirname, "..", "..", "..", "plugins"));
  });

  it("Einstellungen aus der Umgebung", () => {
    const { config } = loadConfig({
      QUINE_DATA_DIR: tempDir(),
      QUINE_HOST: "0.0.0.0",
      QUINE_UI_TOKEN: "ui-token",
      QUINE_PORT: "8080",
      QUINE_MAX_ATTEMPTS: "5",
      QUINE_LOCK_MS: "1000",
      QUINE_WORKER_TOKEN: "t",
    });
    expect(config).toMatchObject({ host: "0.0.0.0", port: 8080, maxAttempts: 5, lockMs: 1000, workerToken: "t", uiToken: "ui-token" });
  });

  it("QUINE_CHAT_INBOUND_PORT und QUINE_CHAT_INBOUND_HOST: ohne Wert aus, Adresse wie QUINE_HOST", () => {
    const off = loadConfig({ QUINE_DATA_DIR: tempDir() }).config;
    expect(off).toMatchObject({ chatInboundPort: undefined, chatInboundHost: "127.0.0.1" });
    const same = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_HOST: "0.0.0.0", QUINE_UI_TOKEN: "t", QUINE_CHAT_INBOUND_PORT: "3003" }).config;
    expect(same).toMatchObject({ chatInboundPort: 3003, chatInboundHost: "0.0.0.0" });
    const own = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_CHAT_INBOUND_PORT: "3003", QUINE_CHAT_INBOUND_HOST: "10.0.0.5" }).config;
    expect(own).toMatchObject({ chatInboundPort: 3003, chatInboundHost: "10.0.0.5" });
  });

  it("QUINE_MCP_PORT und QUINE_MCP_HOST: ohne Wert aus, Adresse wie QUINE_HOST, Standard der Ratenbegrenzung 60 je Minute", () => {
    const off = loadConfig({ QUINE_DATA_DIR: tempDir() }).config;
    expect(off).toMatchObject({ mcpPort: undefined, mcpHost: "127.0.0.1", mcpRateLimit: 60, mcpRateWindowMs: 60_000 });
    const same = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_HOST: "0.0.0.0", QUINE_UI_TOKEN: "t", QUINE_MCP_PORT: "3002" }).config;
    expect(same).toMatchObject({ mcpPort: 3002, mcpHost: "0.0.0.0" });
    const own = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_MCP_PORT: "3002", QUINE_MCP_HOST: "10.0.0.5" }).config;
    expect(own).toMatchObject({ mcpPort: 3002, mcpHost: "10.0.0.5" });
    expect(loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_MCP_PORT: "" }).config.mcpPort).toBeUndefined();
  });

  it.each(["abc", "0", "-1", "70000", "3.5"])("ungültig: QUINE_MCP_PORT=%s", (value) => {
    expect(() => loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_MCP_PORT: value })).toThrow("QUINE_MCP_PORT");
  });

  it("QUINE_INTAKE_POLL_MS und QUINE_WEB_PUBLIC_URL aus der Umgebung (Schrägstrich am Ende fällt weg)", () => {
    const { config } = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_INTAKE_POLL_MS: "0", QUINE_WEB_PUBLIC_URL: "https://quine.example.org/" });
    expect(config).toMatchObject({ intakePollMs: 0, webPublicUrl: "https://quine.example.org" });
  });

  it.each([
    ["QUINE_INTAKE_POLL_MS", "abc"],
    ["QUINE_INTAKE_POLL_MS", "-5"],
    ["QUINE_WEB_PUBLIC_URL", "keine-url"],
    ["QUINE_WEB_PUBLIC_URL", "ftp://quine.example.org"],
    ["QUINE_WEB_PUBLIC_URL", "https://nutzer:geheim@quine.example.org"],
  ])("ungültig: %s=%s", (name, value) => {
    expect(() => loadConfig({ QUINE_DATA_DIR: tempDir(), [name]: value })).toThrow(name);
  });

  it.each([
    ["QUINE_PORT", "abc"],
    ["QUINE_PORT", "-1"],
    ["QUINE_MAX_ATTEMPTS", "0"],
    ["QUINE_MAX_ATTEMPTS", "2.5"],
    ["QUINE_LOCK_MS", "0"],
  ])("ungültig: %s=%s", (name, value) => {
    expect(() => loadConfig({ QUINE_DATA_DIR: tempDir(), [name]: value })).toThrow(name);
  });

  it(".env im Datenordner liefert Werte; die echte Umgebung hat Vorrang; leere Variablen zählen als nicht gesetzt", () => {
    const dir = tempDir();
    writeFileSync(join(dir, ".env"), "QUINE_WORKER_TOKEN=aus-datei\nQUINE_PORT=4000\nQUINE_HOST=localhost\n");
    const fromFile = loadConfig({ QUINE_DATA_DIR: dir });
    expect(fromFile.config).toMatchObject({ workerToken: "aus-datei", port: 4000, host: "localhost" });
    expect(fromFile.env["QUINE_WORKER_TOKEN"]).toBe("aus-datei");

    const both = loadConfig({ QUINE_DATA_DIR: dir, QUINE_WORKER_TOKEN: "aus-umgebung", QUINE_PORT: "" });
    expect(both.config).toMatchObject({ workerToken: "aus-umgebung", port: 4000 });
  });

  it("QUINE_DATA_DIR in der .env wirkt nicht (der Ordner muss vorher bekannt sein)", () => {
    const dir = tempDir();
    const other = tempDir();
    writeFileSync(join(dir, ".env"), `QUINE_DATA_DIR=${other}\n`);
    expect(loadConfig({ QUINE_DATA_DIR: dir }).config.dataDir).toBe(dir);
  });

  it("Überschreibungen für Tests; undefined wird ignoriert", () => {
    const dir = tempDir();
    const { config } = loadConfig({}, { dataDir: dir, dbPath: ":memory:", maxAttempts: undefined as unknown as number });
    expect(config.dataDir).toBe(dir);
    expect(config.dbPath).toBe(":memory:");
    expect(config.maxAttempts).toBe(3);
  });
});

describe("QUINE_HOST und QUINE_UI_TOKEN", () => {
  it.each(["127.0.0.1", "localhost", "::1", "[::1]"])("%s: lokal, kein UI-Token nötig", (host) => {
    const { config } = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_HOST: host });
    expect(config.host).toBe(host);
    expect(config.uiToken).toBeUndefined();
  });

  it("Standard ist 127.0.0.1", () => {
    expect(loadConfig({ QUINE_DATA_DIR: tempDir() }).config.host).toBe("127.0.0.1");
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
  });

  it.each(["0.0.0.0", "::", "192.168.1.5", "quine.example.test", "127.0.0.2"])("%s: Start nur mit QUINE_UI_TOKEN", (host) => {
    expect(() => loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_HOST: host })).toThrow(/QUINE_UI_TOKEN/);
    expect(() => loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_HOST: host, QUINE_UI_TOKEN: "" })).toThrow(/QUINE_UI_TOKEN/);
    const { config } = loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_HOST: host, QUINE_UI_TOKEN: "geheim" });
    expect(config.uiToken).toBe("geheim");
  });

  it("ein UI-Token ist auch lokal erlaubt (dann gilt es auch lokal); aus der .env lesbar", () => {
    expect(loadConfig({ QUINE_DATA_DIR: tempDir(), QUINE_UI_TOKEN: "t" }).config.uiToken).toBe("t");
    const dir = tempDir();
    writeFileSync(join(dir, ".env"), "QUINE_HOST=0.0.0.0\nQUINE_UI_TOKEN=aus-datei\n");
    expect(loadConfig({ QUINE_DATA_DIR: dir }).config).toMatchObject({ host: "0.0.0.0", uiToken: "aus-datei" });
  });
});

describe("QUINE_BOOTSTRAP_ADMIN und QUINE_DEFAULT_ROLE (Entscheidung 0017)", () => {
  const load = (env: Record<string, string>) => loadConfig({ QUINE_DATA_DIR: tempDir(), ...env }).config;

  it("Standard: kein Bootstrap-Admin, neue Benutzer sind viewer", () => {
    const config = load({});
    expect(config.bootstrapAdmin).toBeUndefined();
    expect(config.defaultRole).toBe("viewer");
  });

  it("liest beide Variablen (Rolle ohne Beachtung der Schreibweise, Login ohne Leerraum am Rand)", () => {
    const config = load({ QUINE_BOOTSTRAP_ADMIN: " ada ", QUINE_DEFAULT_ROLE: "Member" });
    expect(config.bootstrapAdmin).toBe("ada");
    expect(config.defaultRole).toBe("member");
  });

  it("eine leere Variable zählt als nicht gesetzt", () => {
    const config = load({ QUINE_BOOTSTRAP_ADMIN: "", QUINE_DEFAULT_ROLE: "" });
    expect(config.bootstrapAdmin).toBeUndefined();
    expect(config.defaultRole).toBe("viewer");
  });

  it("ungültige Rolle: klare Startfehlermeldung", () => {
    expect(() => load({ QUINE_DEFAULT_ROLE: "chef" })).toThrow(/QUINE_DEFAULT_ROLE: "chef" ist keine Rolle \(erlaubt: admin, maintainer, member, viewer\)/);
  });
});

describe("QUINE_LOG_LEVEL", () => {
  const load = (env: Record<string, string>) => loadConfig({ QUINE_DATA_DIR: tempDir(), ...env }).config;

  it("Standard info; leer zählt als nicht gesetzt", () => {
    expect(load({}).logLevel).toBe("info");
    expect(load({ QUINE_LOG_LEVEL: "" }).logLevel).toBe("info");
  });

  it("gültige Werte, Schreibweise egal", () => {
    expect(load({ QUINE_LOG_LEVEL: "DEBUG" }).logLevel).toBe("debug");
    expect(load({ QUINE_LOG_LEVEL: " warn " }).logLevel).toBe("warn");
    expect(load({ QUINE_LOG_LEVEL: "error" }).logLevel).toBe("error");
  });

  it("ungültiger Wert: klare Startfehlermeldung", () => {
    expect(() => load({ QUINE_LOG_LEVEL: "laut" })).toThrow(/QUINE_LOG_LEVEL: "laut" ist keine Logstufe \(erlaubt: debug, info, warn, error\)/);
  });
});

describe("QUINE_TRUST_PROXY", () => {
  const load = (env: Record<string, string>) => loadConfig({ QUINE_DATA_DIR: tempDir(), ...env }).config;

  it("Standard aus; nur der Wert 1 schaltet ein", () => {
    expect(load({}).trustProxy).toBe(false);
    expect(load({ QUINE_TRUST_PROXY: "" }).trustProxy).toBe(false);
    for (const value of ["0", "true", "yes", "2", "on"]) expect(load({ QUINE_TRUST_PROXY: value }).trustProxy).toBe(false);
    expect(load({ QUINE_TRUST_PROXY: "1" }).trustProxy).toBe(true);
    expect(load({ QUINE_TRUST_PROXY: " 1 " }).trustProxy).toBe(true);
  });
});
