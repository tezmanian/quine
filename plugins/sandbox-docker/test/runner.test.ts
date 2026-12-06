import { describe, expect, it } from "vitest";
import { spawnRunner } from "../src/runner.js";

const node = process.execPath;

describe("spawnRunner", () => {
  it("Ausgabe, Exitcode, Umgebung", async () => {
    const r = await spawnRunner(node, ["-e", "console.log(process.env.QUINE_T); console.error('fehler'); process.exit(3)"], { env: { QUINE_T: "wert" } });
    expect(r).toEqual({ code: 3, stdout: "wert\n", stderr: "fehler\n", timedOut: false });
  });

  it("Umgebungsvariablen lassen sich entfernen", async () => {
    process.env.QUINE_REMOVE_ME = "da";
    const r = await spawnRunner(node, ["-e", "console.log(String(process.env.QUINE_REMOVE_ME))"], { env: { QUINE_REMOVE_ME: undefined } });
    expect(r.stdout.trim()).toBe("undefined");
    delete process.env.QUINE_REMOVE_ME;
  });

  it("Zeitlimit beendet den Prozess: code 124, timedOut", async () => {
    const started = Date.now();
    const r = await spawnRunner(node, ["-e", "setTimeout(() => {}, 30000)"], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(r.code).toBe(124);
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("unbekanntes Programm: code 127 mit lesbarer Meldung, kein Absturz", async () => {
    const r = await spawnRunner("gibt-es-nicht-quine", []);
    expect(r.code).toBe(127);
    expect(r.stderr).toMatch(/nicht gefunden/);
  });

  it("begrenzt die Ausgabe und weist darauf hin", async () => {
    const r = await spawnRunner(node, ["-e", "process.stdout.write('x'.repeat(5000))"], { maxOutputBytes: 1000 });
    expect(r.stdout.startsWith("x".repeat(1000))).toBe(true);
    expect(r.stdout).toContain("gekürzt");
    expect(r.stdout.length).toBeLessThan(1100);
  });

  it("Argumente gehen unverändert durch, auch mit Leerzeichen, Anführungszeichen und Shell-Zeichen", async () => {
    const tricky = ["a b", 'c"d', "e'f", "$(echo x)", "`x`", "; echo gefaehrlich", "*", "ü"];
    const r = await spawnRunner(node, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", ...tricky]);
    expect(JSON.parse(r.stdout)).toEqual(tricky);
  });
});
