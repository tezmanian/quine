import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { consoleLogger } from "../src/log.js";
import { startQuine } from "../src/quine.js";
import { tempDir } from "./helpers.js";

afterEach(() => vi.restoreAllMocks());

function spyConsole() {
  return {
    debug: vi.spyOn(console, "debug").mockImplementation(() => {}),
    info: vi.spyOn(console, "info").mockImplementation(() => {}),
    warn: vi.spyOn(console, "warn").mockImplementation(() => {}),
    error: vi.spyOn(console, "error").mockImplementation(() => {}),
  };
}

function emitAll(log: ReturnType<typeof consoleLogger>): void {
  log.debug("d");
  log.info("i");
  log.warn("w");
  log.error("e");
}

describe("consoleLogger", () => {
  it("Standard und info: debug entfällt, der Rest erscheint", () => {
    for (const log of [consoleLogger("x"), consoleLogger("x", "info")]) {
      const spies = spyConsole();
      emitAll(log);
      expect(spies.debug).not.toHaveBeenCalled();
      expect(spies.info).toHaveBeenCalledWith("[x]", "i");
      expect(spies.warn).toHaveBeenCalledTimes(1);
      expect(spies.error).toHaveBeenCalledTimes(1);
      vi.restoreAllMocks();
    }
  });

  it("debug: alles erscheint", () => {
    const spies = spyConsole();
    emitAll(consoleLogger("x", "debug"));
    expect(spies.debug).toHaveBeenCalledWith("[x]", "d");
    expect(spies.info).toHaveBeenCalledTimes(1);
    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.error).toHaveBeenCalledTimes(1);
  });

  it("warn: nur warn und error", () => {
    const spies = spyConsole();
    emitAll(consoleLogger("x", "warn"));
    expect(spies.debug).not.toHaveBeenCalled();
    expect(spies.info).not.toHaveBeenCalled();
    expect(spies.warn).toHaveBeenCalledTimes(1);
    expect(spies.error).toHaveBeenCalledTimes(1);
  });
});

describe("Octokit-Zeilen im Server-Log", () => {
  const allFixtures = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "plugins");
  const fixtures = mkdtempSync(join(tmpdir(), "quine-log-fixtures-"));
  cpSync(allFixtures, fixtures, { recursive: true, filter: (src) => !src.includes("auth-fake") });
  afterAll(() => rmSync(fixtures, { recursive: true, force: true }));

  async function consoleLinesFor(level?: string): Promise<string[]> {
    const spies = spyConsole();
    const quine = await startQuine({
      env: { QUINE_DATA_DIR: tempDir(), QUINE_PLUGINS_DIR: fixtures, ...(level === undefined ? {} : { QUINE_LOG_LEVEL: level }) },
    });
    await quine.close();
    return Object.values(spies).flatMap((spy) => spy.mock.calls.map((call) => call.map(String).join(" ")));
  }

  it("Standard (info): keine Octokit-Zeile", async () => {
    const lines = await consoleLinesFor();
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.filter((l) => l.includes("Octokit"))).toEqual([]);
  });

  it("QUINE_LOG_LEVEL=DEBUG: Octokit-Zeile erscheint", async () => {
    const lines = await consoleLinesFor("DEBUG");
    expect(lines.some((l) => l.includes("Octokit"))).toBe(true);
  });
});
