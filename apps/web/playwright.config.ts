import { defineConfig } from "@playwright/test";

/**
 * Smoke-Test gegen einen echten Server (Port 3101) mit Fake-Agent und Fake-Sandbox (Entscheidung 0013, Punkt 5).
 * Die Web-UI läuft aus dem Build (`pnpm -r build`), nicht im Entwicklungsmodus; sie ist hier der Einstieg auf Port 3100.
 *
 *   pnpm -r build
 *   pnpm --filter @quine/web exec playwright install chromium    # einmalig
 *   pnpm --filter @quine/web test:e2e
 *
 * `pnpm test` führt diesen Test nicht aus (er braucht Browser); die CI hat dafür einen eigenen Job.
 */
export const WEB_PORT = 3100;
export const SERVER_PORT = 3101;
/** Steuer-Port des e2e-Stacks (setzt den Fake-Zustand zwischen Tests zurück) */
export const CONTROL_PORT = 3104;
export const UI_TOKEN = "e2e-ui-token-not-secret";
export const WORKER_TOKEN = "e2e-worker-token-not-secret";

export default defineConfig({
  testDir: "./e2e",
  // `auth.spec.ts` braucht einen Server mit auth-Plugin: eigene Konfiguration (playwright.auth.config.ts)
  testIgnore: /auth\.spec\.ts/,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // In der CI zusätzlich `::error`-Annotationen mit dem Testnamen (Quelle der Wackler-Liste); lokal nur die Liste
  reporter: process.env.GITHUB_ACTIONS === "true" ? [["list"], ["github"]] : [["list"]],
  globalSetup: "./e2e/global-setup.ts",
  use: {
    baseURL: `http://127.0.0.1:${WEB_PORT}`,
    locale: "de-DE",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node scripts/run.mjs",
    port: WEB_PORT,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      QUINE_WEB_PORT: String(WEB_PORT),
      QUINE_WEB_HOST: "127.0.0.1",
      QUINE_SERVER_URL: `http://127.0.0.1:${SERVER_PORT}`,
      QUINE_UI_TOKEN: UI_TOKEN,
    },
  },
});
