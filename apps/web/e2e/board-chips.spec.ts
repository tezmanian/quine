import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

let cleanup: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await cleanup?.();
});

/** Board-Karte bei schmaler Breite: Chips brechen um und bleiben innerhalb der Karte (nichts wird abgeschnitten). */
test("Chips der Board-Karte liegen bei schmaler Breite innerhalb der Karte", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };
  const project = (await (await request.post(`${api}/api/projects`, { headers, data: { name: "Chip-Projekt", repoUrl: "https://example.test/acme/chips", scmPlugin: "@quine/plugin-scm-fake" } })).json()) as { id: string };
  const task = (await (await request.post(`${api}/api/tasks`, { headers, data: { projectId: project.id, title: "Aufgabe mit Chips" } })).json()) as { id: string };
  cleanup = async () => {
    await request.post(`${api}/api/tasks/${task.id}/cancel`, { headers, data: {} });
  };

  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(`/board?project=${project.id}`);
  const card = page.getByTestId("task-card-wrap").filter({ hasText: "Aufgabe mit Chips" }).first();
  await expect(card).toBeVisible();
  const row = card.getByTestId("card-chip-row");
  await expect(row).toBeVisible();
  await expect(row).toHaveCSS("flex-wrap", "wrap");
  await expect(card.getByTestId("task-status-chip")).toHaveAttribute("title", /.+/);

  const cardBox = (await card.boundingBox())!;
  const chips = await row.locator("> *").all();
  expect(chips.length).toBeGreaterThan(0);
  for (const chip of chips) {
    const box = (await chip.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
  }
});
