import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { removeTree } from "./helpers.js";

const enotempty = (): Error => Object.assign(new Error("ENOTEMPTY"), { code: "ENOTEMPTY" });

describe("removeTree", () => {
  it("löscht ein Verzeichnis, in das noch geschrieben wird", async () => {
    const dir = mkdtempSync(join(tmpdir(), "quine-server-cleanup-"));
    let n = 0;
    const timer = setInterval(() => {
      try {
        writeFileSync(join(dir, `f${n++}.json`), "{}");
      } catch {
        // Ordner schon gelöscht
      }
    }, 1);
    setTimeout(() => clearInterval(timer), 300);
    await removeTree(dir, { delayMs: 50, retries: 40 });
    await new Promise((r) => setTimeout(r, 400));
    clearInterval(timer);
    // Der Schreiber legt nur in vorhandenen Ordnern an; am Ende muss der Ordner weg sein.
    expect(existsSync(dir)).toBe(false);
  });

  it("warnt nach den Wiederholungen statt zu scheitern", async () => {
    const warn = vi.fn();
    const rm = vi.fn(() => Promise.reject(enotempty()));
    await expect(removeTree("/tmp/x", { retries: 2, delayMs: 1, warn, rm })).resolves.toBe(false);
    expect(rm).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain("/tmp/x");
  });

  it("wiederholt ENOTEMPTY und EBUSY bis zum Erfolg", async () => {
    const warn = vi.fn();
    const errors = [enotempty(), Object.assign(new Error("EBUSY"), { code: "EBUSY" })];
    const rm = vi.fn(() => {
      const e = errors.shift();
      return e ? Promise.reject(e) : Promise.resolve();
    });
    await expect(removeTree("/tmp/y", { retries: 5, delayMs: 1, warn, rm })).resolves.toBe(true);
    expect(rm).toHaveBeenCalledTimes(3);
    expect(warn).not.toHaveBeenCalled();
  });

  it("wirft andere Fehler weiter", async () => {
    const rm = () => Promise.reject(Object.assign(new Error("kaputt"), { code: "EIO" }));
    await expect(removeTree("/tmp/z", { delayMs: 1, rm })).rejects.toThrow("kaputt");
  });
});
