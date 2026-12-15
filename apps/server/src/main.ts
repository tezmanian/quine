import { startQuine } from "./quine.js";
import { listen } from "./server.js";

/** Startpunkt: `pnpm --filter @quine/server start` (nach `pnpm -r build`). */
async function main(): Promise<void> {
  const quine = await startQuine();
  const server = await listen(quine);
  quine.pullRequests.start(); // fragt offene Pull Requests ab (QUINE_PR_POLL_MS)
  quine.intake.start(); // fragt die Ticketsysteme ab (QUINE_INTAKE_POLL_MS)
  quine.chat.start(); // meldet Chat-Plugins an, solange chat.enabled für ein Projekt gilt
  quine.clarifications.start(); // Erinnerung und Frist für Rückfragen (jede Minute)

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    quine.log.info("Server wird beendet", { signal });
    void server
      .close()
      .then(() => quine.close())
      .then(() => exitWhenIdle(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("[server] Start fehlgeschlagen:", error instanceof Error ? error.message : error);
  process.exit(1);
});

/** Exitcode setzen und Node selbst enden lassen; `process.exit()` mit offenen Handles stürzt unter Windows ab (libuv-Assertion). */
function exitWhenIdle(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), 10_000).unref();
}
