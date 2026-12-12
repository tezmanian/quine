import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

let cleanup: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await cleanup?.();
});

// Läuft bewusst nach smoke.spec.ts (Dateiname „zz-“), wie die anderen späten Tests: Der Smoke-Test scheitert, wenn vorher ein anderer e2e-Test lief (#154).
/** Umschalten auf Englisch: Menü, Board-Spalten und Aufgabenseite; `<html lang>` folgt, die Adresse bekommt kein Präfix. Danach zurück auf Deutsch. */
test("Sprache auf Englisch umschalten und zurück", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };
  const projects = (await (await request.get(`${api}/api/projects`, { headers })).json()) as { id: string }[];
  const projectId = projects[0]?.id;
  expect(projectId, "ein Projekt aus früheren Tests").toBeTruthy();
  const task = (await (await request.post(`${api}/api/tasks`, { headers, data: { projectId, title: "Sprachtest" } })).json()) as { id: string };
  cleanup = async () => {
    await request.post(`${api}/api/tasks/${task.id}/cancel`, { headers, data: {} });
  };

  // Standard: Deutsch (Browser-Sprache de-DE)
  await page.goto("/board");
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("navigation", { name: "Hauptmenü" })).toContainText("Einstellungen");

  await page.getByTestId("language-en").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page).toHaveURL(/127\.0\.0\.1:\d+\/board$/);
  const nav = page.getByRole("navigation", { name: "Main menu" });
  for (const label of ["Cockpit", "Board", "Archive", "Send task", "Projects", "Plugins", "Settings"]) await expect(nav).toContainText(label);
  await expect(page.getByTestId("column-planning")).toContainText("Being planned");
  await expect(page.getByTestId("column-awaiting-approval")).toContainText("Plan awaiting approval");
  await expect(page.getByTestId("new-task")).toHaveText("New task");

  await page.goto(`/tasks/${task.id}`);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}$`));
  await expect(page.getByRole("heading", { name: "Details" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "History" })).toBeVisible();

  // Archiv, Einstellungen und Admin-Seite auf Englisch
  await page.goto("/tasks");
  await expect(page.getByRole("heading", { name: "Archive", level: 1 })).toBeVisible();
  await page.goto("/settings");
  await expect(page.getByRole("heading", { name: "Settings", level: 1 })).toBeVisible();
  await page.goto("/admin/users");
  await expect(page.getByRole("heading", { name: "Users", level: 1 }).first()).toBeVisible();

  await page.goto(`/tasks/${task.id}`);
  await page.getByTestId("language-de").click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(page.getByRole("heading", { name: "Verlauf" })).toBeVisible();
});
