import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const exitModule = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "exit.ts");

describe("exitWhenIdle", () => {
  it("setzt den Exitcode und endet von selbst, auch mit einer gerade benutzten keep-alive-Verbindung", async () => {
    const server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const script = `
        const { exitWhenIdle } = await import(${JSON.stringify(exitModule)});
        await (await fetch("http://127.0.0.1:${port}/")).text();
        exitWhenIdle(3, 2000);
      `;
      const started = Date.now();
      // Asynchron: Der HTTP-Server läuft in diesem Prozess und muss antworten können.
      const child = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "pipe"] });
      let stderr = "";
      child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
      const status = await new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      expect(stderr).not.toContain("Assertion failed");
      expect(status).toBe(3);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      server.close();
    }
  });
});
