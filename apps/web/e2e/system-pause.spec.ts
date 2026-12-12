import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

const api = `http://127.0.0.1:${SERVER_PORT}`;
const headers = { Authorization: `Bearer ${UI_TOKEN}` };

test.afterEach(async ({ request }) => {
  await request.post(`${api}/api/system/resume`, { headers, data: {} });
});

/** Seite Worker: „Alle Jobs pausieren“ zeigt das Banner auf allen Seiten, „Fortsetzen“ im Banner hebt es auf. */
test("globale Pause: Knopf auf der Seite Worker, Banner überall, Fortsetzen", async ({ page }) => {
  await page.goto("/workers");
  await expect(page.getByTestId("system-pause-banner")).toHaveCount(0);
  await page.getByTestId("system-pause-button").click();
  await expect(page.getByTestId("system-pause-banner")).toBeVisible();
  await expect(page.getByTestId("system-pause-text")).toContainText("Pausiert von");

  await page.goto("/board");
  await expect(page.getByTestId("system-pause-text")).toContainText("seit");

  await page.getByTestId("system-resume-button").click();
  await expect(page.getByTestId("system-pause-banner")).toHaveCount(0);
});
