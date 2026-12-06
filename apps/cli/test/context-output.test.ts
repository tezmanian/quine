import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { loadContext, repoRoot } from "../src/context.js";
import { LinePrefixer, paint, useColor } from "../src/output.js";
import { makeContext, tempDir } from "./helpers.js";

describe("Kontext: ein Datenordner, eine .env", () => {
  it("der Standard-Datenordner liegt im Hauptverzeichnis des Repos, nicht im Arbeitsverzeichnis", () => {
    const cwd = process.cwd();
    const elsewhere = tempDir();
    process.chdir(elsewhere);
    try {
      const ctx = loadContext({}, "/repo/quine");
      expect(ctx.dataDir).toBe(join("/repo/quine", "data"));
      expect(ctx.envFile).toBe(join(ctx.dataDir, ".env"));
      expect(ctx.dataDir).not.toContain(elsewhere);
    } finally {
      process.chdir(cwd);
    }
  });

  it("repoRoot zeigt vom Quellordner des Pakets aus auf das Hauptverzeichnis (pnpm-workspace.yaml liegt dort)", async () => {
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(repoRoot(), "pnpm-workspace.yaml"))).toBe(true);
  });

  it("QUINE_DATA_DIR (auch leer = nicht gesetzt); die .env liefert Werte, echte Variablen haben Vorrang, leere zählen nicht", () => {
    const ctx = makeContext({ QUINE_PORT: "4000", GITHUB_TOKEN: "", QUINE_UI_TOKEN: "aus-prozess" }, { ".env": "GITHUB_TOKEN=aus-datei\nQUINE_UI_TOKEN=aus-datei\nQUINE_WORKER_TOKEN='abc'\n" });
    expect(ctx.env["GITHUB_TOKEN"]).toBe("aus-datei"); // leere Variable gilt als nicht gesetzt
    expect(ctx.env["QUINE_UI_TOKEN"]).toBe("aus-prozess");
    expect(ctx.env["QUINE_WORKER_TOKEN"]).toBe("abc");
    expect(ctx.fileEnv["QUINE_UI_TOKEN"]).toBe("aus-datei");
    expect(ctx.serverPort).toBe(4000);
    expect(ctx.serverUrl).toBe("http://127.0.0.1:4000");
  });

  it("Standardports 3001 (Server) und 3000 (Web-UI); QUINE_SERVER_URL überschreibt; ungültige Ports sind ein Fehler", () => {
    const ctx = makeContext();
    expect([ctx.serverPort, ctx.webPort, ctx.serverUrl]).toEqual([3001, 3000, "http://127.0.0.1:3001"]);
    expect(makeContext({ QUINE_SERVER_URL: "https://quine.example.org/" }).serverUrl).toBe("https://quine.example.org");
    expect(() => makeContext({ QUINE_PORT: "99999" })).toThrow(/QUINE_PORT/);
    expect(() => makeContext({ QUINE_WEB_PORT: "abc" })).toThrow(/QUINE_WEB_PORT/);
  });
});

describe("Ausgabe", () => {
  it("LinePrefixer: Zeilen mit Kennzeichnung, unvollständige Zeilen warten, CRLF, flush schreibt den Rest", () => {
    const lines: string[] = [];
    const p = new LinePrefixer("server", "cyan", (l) => lines.push(l), false, 6);
    p.push("eins\nzw");
    p.push("ei\r\ndrei");
    expect(lines).toEqual(["[server] eins", "[server] zwei"]);
    p.flush();
    expect(lines.at(-1)).toBe("[server] drei");
    p.flush();
    expect(lines).toHaveLength(3);
  });

  it("Kennzeichnungen sind gleich breit; Farben nur auf Wunsch", () => {
    const lines: string[] = [];
    new LinePrefixer("web", "green", (l) => lines.push(l), false, 6).push("a\n");
    new LinePrefixer("worker", "magenta", (l) => lines.push(l), false, 6).push("b\n");
    expect(lines).toEqual(["[web]    a", "[worker] b"]);
    const colored: string[] = [];
    new LinePrefixer("web", "green", (l) => colored.push(l), true, 6).push("a\n");
    expect(colored[0]).toContain("\u001b[32m");
    expect(paint("x", "red", false)).toBe("x");
  });

  it("useColor: Terminal ja, NO_COLOR nein, FORCE_COLOR ja", () => {
    expect(useColor({ isTTY: true }, {})).toBe(true);
    expect(useColor({ isTTY: false }, {})).toBe(false);
    expect(useColor({ isTTY: true }, { NO_COLOR: "1" })).toBe(false);
    expect(useColor({ isTTY: false }, { FORCE_COLOR: "1" })).toBe(true);
    expect(useColor({ isTTY: true }, { FORCE_COLOR: "0" })).toBe(true);
  });
});
