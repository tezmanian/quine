import { expect, test } from "@playwright/test";

/** Ohne auth-Plugin gibt es keine gespeicherten Ansichten (Hinweis), Link kopieren und Sortierung in der URL gehen trotzdem. */
test("Board: Sortierung steht in der URL; ohne Anmeldung Hinweis statt gespeicherter Ansichten", async ({ page }) => {
  await page.goto("/board?sort=title&dir=desc&q=zzz-nichts");
  await expect(page.getByTestId("board-sort")).toHaveValue("title");
  await expect(page.getByTestId("board-dir")).toHaveValue("desc");
  await expect(page.getByTestId("saved-views-off")).toBeVisible();
  await expect(page.getByTestId("view-save")).toHaveCount(0);
  await expect(page.getByTestId("view-copy")).toBeVisible();

  await page.getByTestId("board-sort").selectOption("ticket");
  await page.getByTestId("board-apply").click();
  await expect(page).toHaveURL(/sort=ticket/);
  await expect(page).toHaveURL(/q=zzz-nichts/);
  await expect(page.getByTestId("board-sort")).toHaveValue("ticket");
});

test("Archiv: Hinweis ohne Anmeldung, Reset trägt view=none", async ({ page }) => {
  await page.goto("/tasks?q=abc");
  await expect(page.getByTestId("saved-views-off")).toBeVisible();
  await page.getByRole("link", { name: "Zurücksetzen" }).first().click();
  await expect(page).toHaveURL(/view=none/);
});
