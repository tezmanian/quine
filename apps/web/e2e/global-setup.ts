import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { cpSync, mkdirSync, readFileSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listen, startQuine, type Quine, type RunningServer } from "@quine/server";
import { prepareWorker, type PreparedWorker } from "@quine/worker";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { CONTROL_PORT, SERVER_PORT, UI_TOKEN, WEB_PORT } from "../playwright.config";

export interface StackOptions {
  serverPort: number;
  webPort: number;
  /** Mit Test-Anbietern (redirect und form), Bootstrap-Admin `ada` und Freigabe von ada, bob, carol und dave */
  auth?: boolean;
  /** Port eines kleinen Steuer-Servers (nur 127.0.0.1): `POST /reset` setzt den Fake-Zustand zurück (siehe `resetFakeState`) */
  controlPort?: number;
}

/**
 * Startet für den Smoke-Test: den echten Server (Datenbank in einem temporären Ordner, echtes Storage-Plugin), einen echten
 * Worker mit Fake-Agent, Fake-Sandbox (legt echte lokale Klone an) und Fake-SCM sowie ein lokales Git-Remote. Die Fixture-Plugins
 * stammen aus den Tests des Workers.
 */
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..", "..", "..");
const fixtures = join(repoRoot, "apps", "worker", "test", "fixtures", "plugins");
const WORKER_TOKEN = "e2e-worker-token-not-secret";

const silent = { debug() {}, info() {}, warn() {}, error() {} };

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.test", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.test" },
  });
}

/** Ein bare Repo mit erstem Commit auf `main`: der „GitHub“ des Tests. */
function makeRemote(base: string): string {
  const bare = join(base, "remote.git");
  const seed = join(base, "seed");
  git(base, "init", "--quiet", "--bare", "-b", "main", bare);
  git(base, "init", "--quiet", "-b", "main", seed);
  writeFileSync(join(seed, "README.md"), "# E2E\n");
  git(seed, "add", ".");
  git(seed, "commit", "--quiet", "-m", "Anfang");
  git(seed, "push", "--quiet", bare, "main");
  return bare;
}

/**
 * Setzt den geteilten Zustand der Fakes zurück, damit ein Test nichts von einem früheren erbt: Aufrufe, Ausführungen,
 * angelegte Sandboxen und die Plan-Datei. Remote, Klone und PR-Nummern bleiben (Nummern dürfen nicht doppelt vergeben werden).
 */
export function resetFakeState(): void {
  const g = globalThis as unknown as Record<string, Record<string, unknown> | undefined>;
  const scm = g["__fakeScm"];
  if (scm) scm["calls"] = [];
  const sbx = g["__fakeSandbox"];
  if (sbx) {
    sbx["created"] = [];
    sbx["destroyed"] = [];
    sbx["execCalls"] = [];
    delete sbx["planFile"];
  }
}

/** Startet Server und Worker; die Rückgabe baut alles wieder ab. */
export async function startStack({ serverPort, webPort, auth = false, controlPort }: StackOptions): Promise<() => Promise<void>> {
  const base = mkdtempSync(join(tmpdir(), "quine-e2e-"));
  const links: string[] = [];

  // Plugin-Ordner des Servers: das echte Storage-Plugin (kopiert, der Host folgt keinen Verknüpfungen) und das Fake-SCM.
  const serverPlugins = join(base, "server-plugins");
  const realStorage = join(repoRoot, "plugins", "storage-sqlite");
  for (const name of ["quine-plugin.json", "package.json", "dist", "drizzle"]) cpSync(join(realStorage, name), join(serverPlugins, "storage-sqlite", name), { recursive: true });
  const link = join(serverPlugins, "storage-sqlite", "node_modules");
  symlinkSync(join(realStorage, "node_modules"), link, "junction");
  links.push(link);
  cpSync(join(fixtures, "scm-fake"), join(serverPlugins, "scm-fake"), { recursive: true });

  // Test-Anbieter (nur für diesen Lauf, nie in einem Produktionsordner): Weiterleitung und Formular als zwei Plugins.
  const serverData = join(base, "server-data");
  mkdirSync(serverData, { recursive: true });
  if (auth) {
    const fixture = join(here, "fixtures", "auth-test");
    const rules = { allowedUsers: ["ada", "bob", "carol", "dave"] };
    const manifest = JSON.parse(readFileSync(join(fixture, "quine-plugin.json"), "utf8")) as Record<string, unknown>;
    for (const [dir, name] of [["auth-test", "@quine/plugin-auth-test"], ["auth-test-form", "@quine/plugin-auth-test-form"]] as const) {
      cpSync(fixture, join(serverPlugins, dir), { recursive: true });
      writeFileSync(join(serverPlugins, dir, "quine-plugin.json"), JSON.stringify({ ...manifest, name }));
      writeFileSync(join(serverPlugins, dir, "package.json"), JSON.stringify({ name, version: "0.0.0", private: true, type: "module", main: "./index.js" }));
    }
    writeFileSync(
      join(serverData, "plugins.json"),
      JSON.stringify({ "@quine/plugin-auth-test": { variant: "redirect", ...rules }, "@quine/plugin-auth-test-form": { variant: "form", ...rules } }),
    );
    // Wer sich über den redirect-Anbieter anmeldet, bestimmt der Test über diese Datei (Standard: ada).
    process.env["QUINE_E2E_LOGIN_FILE"] = join(base, "login-as");
    writeFileSync(process.env["QUINE_E2E_LOGIN_FILE"], "ada");
  }

  const remote = makeRemote(base);
  const g = globalThis as unknown as Record<string, unknown>;
  g["__fakeScm"] = { calls: [], prStates: {}, nextNumber: 1, remote };
  g["__fakeSandbox"] = { created: [], destroyed: [], execCalls: [], clones: {} };

  // Fake-Agent: plant mit einem Plan; setzt um, indem er eine Datei im Klon anlegt und sie meldet (der Worker meldet sie danach noch einmal).
  g["__fakeAgent"] = {
    script: async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      if (task.phase === "plan") {
        (g["__fakeSandbox"] as { planFile?: string }).planFile = JSON.stringify({
          summary: "Eine Begrüßungsdatei anlegen",
          steps: ["src/hallo.ts anlegen", "Test ergänzen"],
          files: ["src/hallo.ts"],
          tests: ["test/hallo.test.ts"],
          risks: ["keine"],
        });
        yield { type: "message", text: "Ich sehe mir das Projekt an" };
        await sleep(300);
        yield { type: "done", ok: true, summary: "Plan geschrieben" };
        return;
      }
      // Die Plan-Datei gehört zur Planung; ein früherer Plan darf in der Umsetzung nicht mehr herumliegen.
      delete (g["__fakeSandbox"] as { planFile?: string }).planFile;
      yield { type: "message", text: "Ich setze den Plan um" };
      await sleep(300);
      const dir = (ws as { hostPath?: string }).hostPath;
      if (dir === undefined) throw new Error("kein hostPath");
      mkdirSync(join(dir, "src"), { recursive: true });
      writeFileSync(join(dir, "src", "hallo.ts"), "export const hallo = 'Hallo';\n");
      yield { type: "tool_call", name: "Write", input: { file_path: "/workspace/src/hallo.ts" } };
      yield { type: "file_change", path: "src/hallo.ts" };
      await sleep(300);
      yield { type: "done", ok: true, summary: "Datei angelegt" };
    },
  };

  const quine: Quine = await startQuine({
    env: {
      QUINE_DATA_DIR: serverData,
      QUINE_PLUGINS_DIR: serverPlugins,
      QUINE_WORKER_TOKEN: WORKER_TOKEN,
      QUINE_UI_TOKEN: UI_TOKEN,
      QUINE_WEB_ORIGIN: `http://127.0.0.1:${webPort}`,
      ...(auth ? { QUINE_WEB_PUBLIC_URL: `http://127.0.0.1:${webPort}`, QUINE_BOOTSTRAP_ADMIN: "ada" } : {}),
    },
    config: { dbPath: ":memory:", host: "127.0.0.1", port: serverPort, prPollMs: 0 },
    logger: silent,
    pluginLogger: () => silent,
  });
  // Lädt der Host die Test-Anbieter nicht (z. B. ungültiges Manifest), wäre die Anmeldung still aus und die Tests liefen gegen eine offene UI.
  if (auth && !quine.auth) {
    const failed = quine.plugins.list().filter((p) => p.status === "failed").map((p) => `${p.name}: ${p.error?.message ?? ""}`);
    await quine.close();
    throw new Error(`Test-Anbieter nicht aktiv; Anmeldung wäre aus. ${failed.join("; ")}`);
  }
  const server: RunningServer = await listen(quine, { port: serverPort, host: "127.0.0.1" });

  const prepared: PreparedWorker = await prepareWorker({
    env: {
      QUINE_SERVER_URL: `http://127.0.0.1:${serverPort}`,
      QUINE_WORKER_TOKEN: WORKER_TOKEN,
      QUINE_DATA_DIR: join(base, "worker-data"),
      QUINE_PLUGINS_DIR: fixtures,
      QUINE_AGENT_PLUGIN: "@quine/plugin-agent-fake",
      QUINE_SANDBOX_PLUGIN: "@quine/plugin-sandbox-fake",
      QUINE_SCM_PLUGIN: "@quine/plugin-scm-fake",
      QUINE_POLL_MS: "100",
      QUINE_POLL_MAX_MS: "500",
    },
    logger: silent,
    pluginLogger: () => silent,
  });
  const running = prepared.worker.run().catch(() => undefined);
  let control: Server | undefined;
  if (controlPort !== undefined) {
    control = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/reset") resetFakeState();
      res.statusCode = req.method === "POST" && req.url === "/reset" ? 204 : 404;
      res.end();
    });
    await new Promise<void>((ok) => control!.listen(controlPort, "127.0.0.1", ok));
  }

  return async () => {
    if (control) await new Promise<void>((ok) => control!.close(() => ok()));
    await prepared.worker.stop();
    await running;
    await server.close();
    await quine.close();
    for (const l of links) {
      try {
        unlinkSync(l);
      } catch {
        // schon weg
      }
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  return startStack({ serverPort: SERVER_PORT, webPort: WEB_PORT, controlPort: CONTROL_PORT });
}
