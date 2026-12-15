import { defineConfig } from "@playwright/test";
import { UI_TOKEN } from "./playwright.config";

/**
 * Anmeldung mit auth-Plugin (Entscheidung 0017, Abschnitt 4): eigener Server (Port 3103) mit den Test-Anbietern aus
 * `e2e/fixtures/auth-test` und eine eigene Web-UI (Port 3102). Der Smoke-Test läuft getrennt davon ohne auth-Plugin.
 *
 *   pnpm --filter @quine/web exec playwright test -c playwright.auth.config.ts
 */
export const AUTH_WEB_PORT = 3102;
export const AUTH_SERVER_PORT = 3103;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /auth\.spec\.ts/,
  timeout: 120_000,
  expect: { timeout: 30_000 },
  workers: 1,
  fullyParallel: false,
  retries: 0,
  // In der CI zusätzlich `::error`-Annotationen mit dem Testnamen (Quelle der Wackler-Liste); lokal nur die Liste
  reporter: process.env.GITHUB_ACTIONS === "true" ? [["list"], ["github"]] : [["list"]],
  globalSetup: "./e2e/global-setup-auth.ts",
  use: {
    baseURL: `http://127.0.0.1:${AUTH_WEB_PORT}`,
    locale: "de-DE",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "node scripts/run.mjs",
    port: AUTH_WEB_PORT,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      QUINE_WEB_PORT: String(AUTH_WEB_PORT),
      QUINE_WEB_HOST: "127.0.0.1",
      QUINE_WEB_PUBLIC_URL: `http://127.0.0.1:${AUTH_WEB_PORT}`,
      QUINE_SERVER_URL: `http://127.0.0.1:${AUTH_SERVER_PORT}`,
      QUINE_SERVER_PUBLIC_URL: `http://127.0.0.1:${AUTH_SERVER_PORT}`,
      QUINE_UI_TOKEN: UI_TOKEN,
    },
  },
});
