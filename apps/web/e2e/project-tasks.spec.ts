import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Aufgaben-Karte der Projektseite (`/projects/<id>`): Tabelle mit Filtern, Sortierung und Seiten (25 je Seite).
 * Die Aufgaben kommen per Import in ein eigenes Projekt (abgeschlossen, starten keinen Lauf); geprüft wird nur diese Projektseite.
 */
const api = `http://127.0.0.1:${SERVER_PORT}/api`;
const headers = { authorization: `Bearer ${UI_TOKEN}` };

test("Projektaufgaben filtern, sortieren, blättern", async ({ page, request }) => {
  const project = await (await request.post(`${api}/projects`, { headers, data: { name: "Aufgaben-Projekt", repoUrl: "https://example.test/acme/aufgaben", scmPlugin: "@quine/plugin-scm-fake" } })).json();
  expect((await request.patch(`${api}/projects/${project.id}/settings`, { headers, data: { "board.archiveAfterDays": 30 } })).ok()).toBe(true);
  const longTitle = `Langer Titel ${"ohne Zeilenumbruch ".repeat(15)}`.trim();
  const exported = (id: string, title: string, status: string, priority: number, at: string) => ({
    task: { id, projectId: project.id, title, body: "x", source: { kind: "chat" }, status, priority, dependsOn: [], createdAt: at, updatedAt: at },
    plans: [],
    runs: [],
    state: {},
  });
  const now = Date.now();
  const recent = (i: number) => new Date(now - i * 60_000).toISOString();
  const tasks = [
    ...Array.from({ length: 27 }, (_, i) => exported(`e2e-pt-${i + 1}`, `Projektfall ${String(i + 1).padStart(2, "0")}`, "cancelled", 2, recent(i + 2))),
    exported("e2e-pt-lang", longTitle, "done", 0, recent(1)),
    exported("e2e-pt-alt", "Altfall", "done", 2, "2020-01-01T10:00:00.000Z"), // archiviert
  ];
  const file = {
    format: "quine-export",
    version: 1,
    exportedAt: new Date().toISOString(),
    source: { quineVersion: "e2e" },
    included: ["projects", "tasks"],
    projects: [{ project: { id: project.id, name: project.name, repoUrl: project.repoUrl, scmPlugin: project.scmPlugin, automation: project.automation, intakeLabel: project.intakeLabel, maxParallelRuns: project.maxParallelRuns }, settings: {}, tasks }],
  };
  const preview = await request.post(`${api}/import/preview`, { headers: { ...headers, "content-type": "application/gzip" }, data: gzipSync(JSON.stringify(file)) });
  expect(preview.ok()).toBe(true);
  const { importId } = await preview.json();
  expect((await request.post(`${api}/import`, { headers, data: { importId, decisions: { projects: { [project.id]: "uebernehmen" } } } })).ok()).toBe(true);

  const rows = page.getByTestId("project-task-row");
  await page.goto(`/projects/${project.id}`);
  // Standard: alles außer archiviert (28), 25 je Seite, neueste zuerst
  await expect(rows).toHaveCount(25);
  await expect(page.getByTestId("project-task-count")).toContainText("von 28");
  await expect(page.getByRole("columnheader", { name: "Zuletzt geändert" })).toHaveAttribute("aria-sort", "descending");
  await expect(page.getByTestId("project-tasks")).not.toContainText("Altfall");

  // Langer Titel: eine Zeile, voller Titel als title
  const long = page.getByRole("link", { name: /^Langer Titel/ });
  await expect(long).toHaveAttribute("title", longTitle);
  expect((await long.boundingBox())?.height).toBeLessThan(30);

  // Blättern
  await page.getByTestId("project-task-pager").getByRole("link", { name: "Weiter" }).click();
  await expect(page).toHaveURL(/page=2#aufgaben$/);
  await expect(rows).toHaveCount(3);
  await page.getByTestId("project-task-pager").getByRole("link", { name: "Zurück", exact: true }).click();
  await expect(rows).toHaveCount(25);

  // Sortieren nach Titel (aufsteigend), Seite bleibt an der Karte
  await page.getByRole("columnheader", { name: "Titel" }).getByRole("link").click();
  await expect(page).toHaveURL(/sort=title&dir=asc#aufgaben$/);
  await expect(page.getByRole("columnheader", { name: "Titel" })).toHaveAttribute("aria-sort", "ascending");
  await expect(rows.first()).toContainText("Langer Titel");

  // Suche im Titel
  await page.getByTestId("project-task-q").fill("Projektfall 07");
  await page.getByRole("button", { name: "Filtern" }).click();
  await expect(page).toHaveURL(/q=Projektfall\+07/);
  await expect(page).toHaveURL(/sort=title/);
  await expect(rows).toHaveCount(1);

  // Priorität
  await page.goto(`/projects/${project.id}`);
  await page.getByTestId("project-task-priority").selectOption("0");
  await page.getByRole("button", { name: "Filtern" }).click();
  await expect(page).toHaveURL(/priority=0/);
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText("Langer Titel");

  // Statusgruppe „Erledigt“ schließt archivierte Aufgaben ein
  await page.goto(`/projects/${project.id}?status=done`);
  await expect(rows).toHaveCount(2);
  await expect(page.getByTestId("project-tasks")).toContainText("Altfall");
  await page.goto(`/projects/${project.id}?status=cancelled`);
  await expect(rows).toHaveCount(25);
  await page.goto(`/projects/${project.id}?status=running`);
  await expect(rows).toHaveCount(0);
  await expect(page.getByTestId("project-tasks-empty")).toBeVisible();
});
