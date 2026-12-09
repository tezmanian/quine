import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Archiv (`/tasks`): über die Seitenleiste öffnen, nach Titel und nach Ticketnummer (`#123`) suchen, auf die nächste Seite blättern.
 * 60 Chat-Aufgaben entstehen über die API des Servers (alle abgebrochen = abgeschlossen). Aufgaben mit Tracker-Quelle kann die API
 * nicht anlegen; sie kommen über den Import (`/api/import/preview` und `/api/import`) in dasselbe Projekt (gleiche ID und Repo).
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

  // Zwei abgeschlossene Tracker-Aufgaben (Ticket #123 und #124) per Import.
  const exported = (id: string, number: number, status: string) => {
    const at = `2026-01-0${number - 122}T10:00:00.000Z`;
    return {
      task: {
        id,
        projectId: project.id,
        title: `Ticketfall ${number}`,
        body: "x",
        source: { kind: "tracker", externalId: `acme/archiv#${number}`, url: `https://example.test/acme/archiv/issues/${number}` },
        status,
        priority: 2,
        dependsOn: [],
        createdAt: at,
        updatedAt: at,
      },
      plans: [],
      runs: [],
      state: {},
    };
  };
  const file = {
    format: "quine-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    source: { quineVersion: "e2e" },
    included: ["projects", "tasks"],
    projects: [
      {
        project: { id: project.id, name: project.name, repoUrl: project.repoUrl, scmPlugin: project.scmPlugin, automation: project.automation, intakeLabel: project.intakeLabel, maxParallelRuns: project.maxParallelRuns },
        settings: {},
        tasks: [exported("e2e-ticket-123", 123, "cancelled"), exported("e2e-ticket-124", 124, "done")],
      },
    ],
  };
  const preview = await request.post(`${api}/import/preview`, { headers: { ...headers, "content-type": "application/gzip" }, data: gzipSync(JSON.stringify(file)) });
  expect(preview.ok()).toBe(true);
  const { importId } = await preview.json();
  const applied = await request.post(`${api}/import`, { headers, data: { importId, decisions: { projects: { [project.id]: "uebernehmen" } } } });
  expect(applied.ok()).toBe(true);
  expect((await applied.json()).imported.tasks).toBe(2);

  await page.goto("/");
  await page.getByRole("navigation", { name: "Hauptmenü" }).getByRole("link", { name: "Archiv" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole("heading", { name: "Archiv" })).toBeVisible();
  await expect(page.getByTestId("archive-row")).toHaveCount(50);
  await expect(page.getByTestId("archive-count")).toContainText("von 62");
  await expect(page.getByRole("columnheader", { name: "Abgeschlossen am" })).toHaveAttribute("aria-sort", "descending");

  // Nächste Seite: die restlichen 12
  await page.getByRole("link", { name: "Weiter" }).click();
  await expect(page).toHaveURL(/page=2/);
  await expect(page.getByTestId("archive-row")).toHaveCount(12);
  await page.getByTestId("archive-pager").getByRole("link", { name: "Zurück", exact: true }).click();
  await expect(page.getByTestId("archive-row")).toHaveCount(50);

  // Suche nach Titel
  await page.getByTestId("archive-q").fill("Archivfall 07");
  await page.getByRole("button", { name: "Filtern" }).click();
  await expect(page).toHaveURL(/q=Archivfall\+07/);
  await expect(page.getByTestId("archive-row")).toHaveCount(1);
  await expect(page.getByTestId("archive-row")).toContainText("Abgebrochen");

  // Suche nach Ticketnummer
  await page.getByTestId("archive-q").fill("#123");
  await page.getByRole("button", { name: "Filtern" }).click();
  await expect(page).toHaveURL(/q=%23123/);
  await expect(page.getByTestId("archive-row")).toHaveCount(1);
  await expect(page.getByTestId("archive-row")).toContainText("Ticketfall 123");
  await expect(page.getByTestId("archive-row").getByRole("link", { name: "#123" })).toHaveAttribute("href", "https://example.test/acme/archiv/issues/123");
});
