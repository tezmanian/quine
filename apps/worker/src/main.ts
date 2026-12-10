import { consoleLogger } from "./log.js";
import { prepareWorker } from "./startup.js";

/**
 * Startpunkt: `pnpm --filter @quine/worker start` (nach `pnpm -r build`).
 * Nötig: `QUINE_SERVER_URL`, `QUINE_WORKER_TOKEN`; Secrets der Agenten (z. B. `CLAUDE_CODE_OAUTH_TOKEN`) in der
 * Umgebung oder in `<QUINE_DATA_DIR>/.env`. Läuft dort, wo Docker und die Agent-CLIs verfügbar sind.
 */
async function main(): Promise<void> {
  const log = consoleLogger("worker");
  const { worker, config, settings } = await prepareWorker({ logger: log });
  log.info("Worker läuft", { server: config.serverUrl, parallel: config.concurrency, ...(config.workerId ? { workerId: config.workerId } : {}) });

  // Selbsttest des Sandbox-Netzes im Hintergrund: blockiert den Start nicht, ein Fehlschlag ist nur eine Warnung (Web-UI zeigt sie).
  void settings.runSelfTest(true);

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    log.info("Worker wird beendet: laufende Jobs werden abgebrochen und aufgeräumt", { signal });
    void worker.stop().then(() => exitWhenIdle(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));

  await worker.run();
}

main().catch((error: unknown) => {
  console.error("[worker] Start oder Betrieb fehlgeschlagen:", error instanceof Error ? error.message : error);
  process.exit(1);
});

/** Exitcode setzen und Node selbst enden lassen; `process.exit()` mit offenen Handles stürzt unter Windows ab (libuv-Assertion). */
function exitWhenIdle(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 10_000).unref();
}
