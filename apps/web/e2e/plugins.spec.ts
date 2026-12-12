import { expect, test } from "@playwright/test";
import { UI_TOKEN } from "../playwright.config";

/** Plugin-Verwaltung: Liste mit Filtern → Bearbeiten → Speichern → Hinweis „Neustart nötig“ und Verlauf. */
test("Plugins: Liste filtern, bearbeiten, speichern", async ({ page }) => {
  await page.goto("/plugins");
  const rows = page.getByTestId("plugin-row");
  await expect(page.locator("[data-plugin='@quine/plugin-scm-fake']")).toBeVisible();
  const all = await rows.count();

  // Suche und Filter stehen in der URL
  await page.getByTestId("plugin-q").fill("scm-fake");
  await expect(rows).toHaveCount(1);
  await expect(page).toHaveURL(/q=scm-fake/);
  await page.getByTestId("plugin-q").fill("");
  await page.getByTestId("plugin-point").selectOption("scm");
  await expect(page).toHaveURL(/point=scm/);
  expect(await rows.count()).toBeLessThanOrEqual(all);
  for (const point of await rows.locator("td:nth-child(2)").allTextContents()) expect(point).toBe("scm");

  // Bearbeiten
  await page.locator("[data-plugin='@quine/plugin-scm-fake']").getByRole("link", { name: "Bearbeiten" }).click();
  await expect(page.getByTestId("plugin-head")).toContainText("@quine/plugin-scm-fake");
  const form = page.getByTestId("plugin-config-@quine/plugin-scm-fake");
  await form.getByLabel("defaultBase").fill("release");
  await form.getByRole("button", { name: "Speichern" }).click();
  await expect(form.getByTestId("form-ok")).toContainText("Gespeichert");
  await expect(page.getByTestId("restart-hint")).toBeVisible();
  await expect(page.getByTestId("plugin-history-entry").first()).toContainText("Konfiguration gespeichert");

  // Zurück: Hinweis steht auch in der Liste
  await page.getByTestId("plugins-back").click();
  await expect(page.locator("[data-plugin='@quine/plugin-scm-fake']").getByTestId("restart-badge")).toBeVisible();
  expect(await page.content()).not.toContain(UI_TOKEN);
});
