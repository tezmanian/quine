import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Archiv (`/tasks`): über die Seitenleiste öffnen, nach einem Titel suchen, auf die nächste Seite blättern.
 * Die Aufgaben entstehen über die API des Servers (60 Stück, alle abgebrochen = abgeschlossen), weil es dafür keinen anderen Weg gibt.
 */
const api = `http://127.0.0.1:${SERVER_PORT}/api`;
const headers = { authorization: `Bearer ${UI_TOKEN}` };

test("Archiv öffnen, suchen, blättern", async ({ page, request }) => {
  const project = await (await request.post(`${api}/projects`, { headers, data: { name: "Archiv-Projekt", repoUrl: "https://example.test/acme/archiv", scmPlugin: "@quine/plugin-scm-fake" } })).json();
  // Die Aufgaben sollen das Board der anderen Tests nicht füllen: sofort archiviert.
  expect((await request.patch(`${api}/projects/${project.id}/settings`, { headers, data: { "board.archiveAfterDays": 0 } })).ok()).toBe(true);
  for (let i = 1; i <= 60; i++) {
    const task = await (await request.post(`${api}/tasks`, { headers, data: { projectId: project.id, title: `Archivfall ${String(i).padStart(2, "0")}`, body: "x" } })).json();
    expect((await request.post(`${api}/tasks/${task.id}/cancel`, { headers, data: {} })).ok()).toBe(true);
  }

  await page.goto("/");
  await page.getByRole("navigation", { name: "Hauptmenü" }).getByRole("link", { name: "Archiv" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole("heading", { name: "Archiv" })).toBeVisible();
  await expect(page.getByTestId("archive-row")).toHaveCount(50);
  await expect(page.getByTestId("archive-count")).toContainText("von 60");
  await expect(page.getByRole("columnheader", { name: "Abgeschlossen am" })).toHaveAttribute("aria-sort", "descending");

  // Nächste Seite: die restlichen 10
  await page.getByRole("link", { name: "Weiter" }).click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByTestId("archive-row")).toHaveCount(10);
  await page.getByRole("link", { name: "Zurück" }).click();
  await expect(page.getByTestId("archive-row")).toHaveCount(50);

  // Suche
  await page.getByTestId("archive-q").fill("Archivfall 07");
  await page.getByRole("button", { name: "Filtern" }).click();
  await expect(page).toHaveURL(/q=Archivfall\+07/);
  await expect(page.getByTestId("archive-row")).toHaveCount(1);
  await expect(page.getByTestId("archive-row")).toContainText("Abgebrochen");
});
