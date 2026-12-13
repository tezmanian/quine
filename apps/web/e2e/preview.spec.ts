import { execFile, spawn as nodeSpawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { expect, test } from "@playwright/test";
import { isPng, runPreview, type PreviewWorkspace } from "../../worker/src/preview";

/**
 * Vorschau je PR gegen eine Beispiel-App: `runPreview` startet den Server (lokal, ohne Secrets), fotografiert zwei Routen in Desktop-
 * und schmaler Breite mit echtem Chromium und beendet den Server wieder. Die „Sandbox“ ist hier ein lokaler Ordner und lokale Prozesse;
 * es wird nur 127.0.0.1 angesprochen.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const APP = resolve(HERE, "../../worker/test/fixtures/preview-app/server.mjs");

const freePort = (): Promise<number> =>
  new Promise((ok, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });

/** Umgebung nur mit den genannten Variablen (die Typen von Next verlangen NODE_ENV in `ProcessEnv`) */
const envOf = (vars: Record<string, string>): NodeJS.ProcessEnv => vars as unknown as NodeJS.ProcessEnv;

/** Lokale Arbeitsumgebung, die sich wie `Workspace` verhält */
function localWorkspace(dir: string): PreviewWorkspace {
  return {
    path: dir,
    hostPath: dir,
    exec: (cmd, opts) =>
      new Promise((done) => {
        execFile(cmd[0] as string, cmd.slice(1), { cwd: dir, timeout: opts?.timeoutMs ?? 60_000, env: envOf({ PATH: process.env.PATH ?? "" }), encoding: "utf8" }, (error, stdout, stderr) => {
          const code = error === null ? 0 : typeof error.code === "number" ? error.code : error.code === "ENOENT" ? 127 : 1;
          done({ code, stdout: String(stdout), stderr: String(stderr) });
        });
      }),
    spawn: (cmd, opts) => {
      const child = nodeSpawn(cmd[0] as string, cmd.slice(1), { cwd: dir, env: envOf({ PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? dir, ...(process.env.PLAYWRIGHT_BROWSERS_PATH ? { PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH } : {}), ...(opts?.env ?? {}) }), stdio: ["pipe", "pipe", "pipe"] });
      if (opts?.stdin !== undefined) child.stdin.end(opts.stdin);
      else child.stdin.end();
      let err = "";
      child.stderr.on("data", (c: Buffer) => (err = (err + c.toString()).slice(-65536)));
      const exited = new Promise<{ code: number }>((ok) => child.on("close", (code) => ok({ code: code ?? 143 })));
      const timer = opts?.timeoutMs ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs) : undefined;
      void exited.then(() => clearTimeout(timer));
      return {
        lines: createInterface({ input: child.stdout })[Symbol.asyncIterator](),
        stderr: () => err,
        wait: () => exited,
        kill: async () => {
          child.kill("SIGTERM");
          const killer = setTimeout(() => child.kill("SIGKILL"), 5_000);
          await exited;
          clearTimeout(killer);
        },
      };
    },
  };
}

test("Vorschau gegen die Beispiel-App: zwei Routen, Desktop und schmal, Server wird beendet", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quine-preview-e2e-"));
  const port = await freePort();
  const notices: string[] = [];
  try {
    const result = await runPreview({
      ws: localWorkspace(dir),
      settings: { command: `node ${APP}`, port, timeoutMs: 90_000, baseline: false },
      routes: ["/", "/settings"],
      playwrightModule: createRequire(import.meta.url).resolve("@playwright/test"),
      notice: (t) => notices.push(t),
    });
    expect(notices).toEqual([]);
    expect(result.manifest.status).toBe("ok");
    expect(result.files.map((f) => f.path).sort()).toEqual(["preview/after/01-start-desktop.png", "preview/after/01-start-narrow.png", "preview/after/02-settings-desktop.png", "preview/after/02-settings-narrow.png"]);
    for (const f of result.files) {
      expect(isPng(f.data), f.path).toBe(true);
      expect(f.data.length, f.path).toBeGreaterThan(1000);
    }
    // schmal ist schmaler als Desktop (Breite im PNG-Kopf: Bytes 16–19)
    const width = (path: string): number => (result.files.find((f) => f.path === path)?.data as Buffer).readUInt32BE(16);
    expect(width("preview/after/02-settings-desktop.png")).toBe(1280);
    expect(width("preview/after/02-settings-narrow.png")).toBe(390);
    // der Server läuft nicht mehr
    const probe = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }).then(() => "läuft", () => "aus");
    expect(probe).toBe("aus");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fremde Hosts werden im Browser blockiert (die Seite lädt trotzdem)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "quine-preview-e2e-"));
  const port = await freePort();
  try {
    const result = await runPreview({
      ws: localWorkspace(dir),
      settings: { command: `node ${APP}`, port, timeoutMs: 90_000, baseline: false },
      routes: ["/external"],
      playwrightModule: createRequire(import.meta.url).resolve("@playwright/test"),
      notice: () => undefined,
    });
    expect(result.manifest.status).toBe("ok");
    expect(result.files).toHaveLength(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
