import { startQuine } from "./quine.js";
import { listen } from "./server.js";

/** Startpunkt: `pnpm --filter @quine/server start` (nach `pnpm -r build`). */
async function main(): Promise<void> {
  const quine = await startQuine();
  const server = await listen(quine);
  quine.pullRequests.start(); // fragt offene Pull Requests ab (QUINE_PR_POLL_MS)

  let stopping = false;
  const stop = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    quine.log.info("Server wird beendet", { signal });
    void server
      .close()
      .then(() => quine.close())
      .then(() => process.exit(0));
  };
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("SIGTERM", () => stop("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("[server] Start fehlgeschlagen:", error instanceof Error ? error.message : error);
  process.exit(1);
});
