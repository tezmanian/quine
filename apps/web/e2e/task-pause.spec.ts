import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

let cleanup: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await cleanup?.();
});

/** Board-Karte: kleiner Icon-Knopf in der Kopfzeile überdeckt den Titel nicht; Klick pausiert (Chip „Pausiert“, ▶) und setzt fort. */
test("Pausieren-Knopf auf der Karte überdeckt den Titel nicht und schaltet um", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };

  const project = (await (await request.post(`${api}/api/projects`, { headers, data: { name: "Pausen-Projekt", repoUrl: "https://example.test/acme/pause", scmPlugin: "@quine/plugin-scm-fake" } })).json()) as { id: string };
  const title = "Eine recht lange Aufgabe, deren Titel sich über mehrere Zeilen der schmalen Karte erstreckt und trotzdem lesbar bleiben muss";
  const task = (await (await request.post(`${api}/api/tasks`, { headers, data: { projectId: project.id, title } })).json()) as { id: string };
  cleanup = async () => {
    await request.post(`${api}/api/tasks/${task.id}/cancel`, { headers, data: {} });
  };

  await page.goto(`/board?project=${project.id}`);
  const wrap = page.getByTestId("task-card-wrap");
  await expect(wrap).toHaveCount(1);
  await wrap.hover();
  const button = wrap.getByTestId("task-pause-button");
  await expect(button).toBeVisible();
  await expect(button).toHaveAttribute("aria-label", "Aufgabe pausieren");

  const b = (await button.boundingBox())!;
  const l = (await wrap.getByTestId("task-card").boundingBox())!;
  const overlap = b.x < l.x + l.width && b.x + b.width > l.x && b.y < l.y + l.height && b.y + b.height > l.y;
  expect(overlap).toBe(false);

  await button.click();
  await expect(wrap.getByTestId("task-paused-chip")).toHaveText("Pausiert");
  await expect(wrap.getByTestId("task-pause-button")).toHaveAttribute("aria-label", "Aufgabe fortsetzen");
  await expect(wrap.getByTestId("task-pause-button")).toContainText("▶");

  await wrap.getByTestId("task-pause-button").click();
  await expect(wrap.getByTestId("task-paused-chip")).toHaveCount(0);
  await expect(wrap.getByTestId("task-pause-button")).toHaveAttribute("aria-label", "Aufgabe pausieren");
});
