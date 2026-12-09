import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

let cleanup: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await cleanup?.();
});

// Läuft bewusst nach smoke.spec.ts (Dateiname „zz-“): Der Smoke-Test scheitert, wenn vorher ein anderer e2e-Test lief (#154).
/** Board-Kopf: Filter „Blockiert“ zeigt nur die blockierte Karte. Aufgaben entstehen über die Server-API, nicht über die UI. */
test("Filter „Blockiert“ zeigt nur blockierte Karten", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };

  await page.goto("/projects");
  await page.getByLabel("Name").first().fill("Filter-Projekt");
  await page.getByLabel("Adresse des Repos").fill("https://example.test/acme/filter");
  await page.getByRole("button", { name: "Projekt anlegen" }).click();
  await expect(page.getByTestId("project-list")).toContainText("Filter-Projekt");

  const projects = (await (await request.get(`${api}/api/projects`, { headers })).json()) as { id: string; name: string }[];
  const projectId = projects.find((p) => p.name === "Filter-Projekt")?.id;
  expect(projectId).toBeTruthy();
  const create = async (data: object) => ((await (await request.post(`${api}/api/tasks`, { headers, data: { projectId, ...data } })).json()) as { id: string });
  const dead = await create({ title: "Abgebrochene Vorarbeit" });
  expect((await request.post(`${api}/api/tasks/${dead.id}/cancel`, { headers, data: {} })).ok()).toBe(true);
  const waiting = await create({ title: "Wartende Aufgabe", dependsOn: [dead.id] });
  const free = await create({ title: "Freie Aufgabe" });
  // Der Worker hat nur einen Platz: Aufgaben dieses Tests dürfen den Smoke-Test danach nicht aufhalten
  cleanup = async () => {
    for (const id of [waiting.id, free.id]) await request.post(`${api}/api/tasks/${id}/cancel`, { headers, data: {} });
  };

  // Nur dieses Projekt: andere e2e-Tests hinterlassen eigene blockierte Aufgaben.
  await page.goto(`/?project=${projectId}`);
  const blocked = page.getByTestId("filter-blocked");
  await expect(page.getByTestId("filter-all")).toHaveAttribute("aria-pressed", "true");
  await blocked.click();
  await expect(page).toHaveURL(/filter=blocked/);
  await expect(blocked).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("task-card")).toHaveCount(1);
  await expect(page.getByTestId("task-card")).toContainText("Wartende Aufgabe");

  await page.getByLabel("Aufgaben suchen").fill("gibt-es-nicht");
  await page.getByLabel("Aufgaben suchen").press("Enter");
  await expect(page.getByTestId("board-no-match")).toContainText("Keine Aufgabe passt");
  await page.getByRole("link", { name: "Filter zurücksetzen" }).click();
  await expect(page).not.toHaveURL(/filter=|q=/);
  await expect(page.getByTestId("filter-all")).toHaveAttribute("aria-pressed", "true");
});
