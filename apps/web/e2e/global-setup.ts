import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { listen, startQuine, type Quine, type RunningServer } from "@quine/server";
import { prepareWorker, type PreparedWorker } from "@quine/worker";
import type { AgentEvent, AgentTask, Workspace } from "@quine/plugin-sdk";
import { SERVER_PORT, UI_TOKEN, WEB_PORT } from "../playwright.config";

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

export default async function globalSetup(): Promise<() => Promise<void>> {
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
    env: { QUINE_DATA_DIR: join(base, "server-data"), QUINE_PLUGINS_DIR: serverPlugins, QUINE_WORKER_TOKEN: WORKER_TOKEN, QUINE_UI_TOKEN: UI_TOKEN, QUINE_WEB_ORIGIN: `http://127.0.0.1:${WEB_PORT}` },
    config: { dbPath: ":memory:", host: "127.0.0.1", port: SERVER_PORT, prPollMs: 0 },
    logger: silent,
    pluginLogger: () => silent,
  });
  const server: RunningServer = await listen(quine, { port: SERVER_PORT, host: "127.0.0.1" });

  const prepared: PreparedWorker = await prepareWorker({
    env: {
      QUINE_SERVER_URL: `http://127.0.0.1:${SERVER_PORT}`,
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

  return async () => {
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
