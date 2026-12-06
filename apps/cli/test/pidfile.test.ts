import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isAlive, livePids, portFree, readPids, stopRecorded, writePids } from "../src/pidfile.js";
import { checkNotRunning, StartError } from "../src/start.js";
import type { Context } from "../src/context.js";

const dir = (): string => mkdtempSync(join(tmpdir(), "quine-pids-"));

function ctxFor(dataDir: string): Context {
  return { dataDir, serverPort: 1, webPort: 2 } as unknown as Context;
}

describe("PID-Datei und pnpm quine stop", () => {
  it("schreibt, liest und erkennt laufende Prozesse; stop beendet sie und entfernt die Datei", async () => {
    const d = dir();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const pid = child.pid as number;
    const exited = new Promise<void>((r) => child.on("exit", () => r()));
    writePids(d, { starter: 999_999_999, startedAt: new Date().toISOString(), services: { server: pid } });
    expect(readPids(d)?.services["server"]).toBe(pid);
    expect(livePids(readPids(d))).toEqual([{ name: "server", pid }]);

    const stopped = await stopRecorded(d);
    await exited;
    expect(stopped).toEqual([{ name: "server", pid }]);
    expect(isAlive(pid)).toBe(false);
    expect(readPids(d)).toBeUndefined();
  });

  it("kaputte oder fehlende Datei: nichts läuft", () => {
    expect(readPids(dir())).toBeUndefined();
    expect(livePids(undefined)).toEqual([]);
  });

  it("portFree erkennt belegte Ports", async () => {
    const server = createServer();
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      expect(await portFree(port)).toBe(false);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
    expect(await portFree(port)).toBe(true);
  });
});

describe("checkNotRunning", () => {
  it("laufende Prozesse aus der PID-Datei: Hinweis auf pnpm quine stop", async () => {
    const d = dir();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      writePids(d, { starter: 999_999_999, startedAt: "", services: { web: child.pid as number } });
      const error = await checkNotRunning(ctxFor(d), async () => true).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(StartError);
      expect((error as StartError).hints).toContain("pnpm quine stop");
    } finally {
      child.kill();
    }
  });

  it("belegte Ports: klare Meldung mit Port und Variable", async () => {
    const error = await checkNotRunning(ctxFor(dir()), async (p) => p !== 1).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StartError);
    expect((error as StartError).message).toContain("1 (Server, QUINE_PORT)");
  });

  it("alles frei: kein Fehler", async () => {
    await expect(checkNotRunning(ctxFor(dir()), async () => true)).resolves.toBeUndefined();
  });
});
