import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/** Befehlspalette (Strg+K) und Tastenkürzel: Aufgabe suchen und mit Enter öffnen, `g b`, `?`. */
test("Palette: Aufgabe suchen, öffnen; Kürzel g b und ?", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };
  const project = (await (await request.post(`${api}/api/projects`, { headers, data: { name: "Palette-Projekt", repoUrl: "https://example.test/acme/palette", scmPlugin: "@quine/plugin-scm-fake" } })).json()) as { id: string };
  const task = (await (await request.post(`${api}/api/tasks`, { headers, data: { projectId: project.id, title: "Palettenaufgabe Zebra" } })).json()) as { id: string };
  try {
    await page.goto("/");
    const dialog = page.getByRole("dialog", { name: "Befehlspalette" });
    // Vor der Hydration ist das Kürzel noch nicht registriert: Tastendruck wiederholen, bis die Palette offen ist.
    await expect(async () => {
      await page.keyboard.press("Control+k");
      await expect(dialog).toBeVisible({ timeout: 1000 });
    }).toPass({ timeout: 20000 });
    const box = dialog.getByRole("combobox");
    await expect(box).toBeFocused();
    await box.fill("zebra");
    await expect(dialog.getByRole("option", { name: /Palettenaufgabe Zebra/ })).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/tasks/${task.id}$`));
    await expect(page.getByTestId("task-title")).toHaveText("Palettenaufgabe Zebra");

    // Escape schließt die Palette
    await page.keyboard.press("Control+k");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // g b → Board
    await page.keyboard.press("g");
    await page.keyboard.press("b");
    await expect(page).toHaveURL(/\/board$/);

    // ? zeigt alle Kürzel
    await page.keyboard.press("?");
    const help = page.getByRole("dialog", { name: "Tastenkürzel" });
    await expect(help).toBeVisible();
    await expect(help).toContainText("Zum Archiv");
    await page.keyboard.press("Escape");
    await expect(help).toBeHidden();
  } finally {
    await request.post(`${api}/api/tasks/${task.id}/cancel`, { headers, data: {} });
  }
});
