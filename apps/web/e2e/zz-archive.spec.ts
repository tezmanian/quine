import { gzipSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Läuft bewusst nach smoke.spec.ts (Dateiname „zz-“): Der Smoke-Test schlägt fehl, wenn vorher ein anderer Test lief (Ursache offen).
 *
 *
 * Archiv (`/tasks`): über die Seitenleiste öffnen, nach Titel und nach Ticketnummer (`#123`) suchen, auf die nächste Seite blättern.
 * Alle Aufgaben (60 Chat-Aufgaben, 2 mit Tracker-Quelle) kommen über den Import (`/api/import/preview` und `/api/import`)
 * in ein Projekt. Importierte, abgeschlossene Aufgaben starten keinen Lauf und belegen so den Worker des Smoke-Tests nicht.
 */
const api = `http://127.0.0.1:${SERVER_PORT}/api`;
const headers = { authorization: `Bearer ${UI_TOKEN}` };

test("Archiv öffnen, suchen, blättern", async ({ page, request }) => {
  const project = await (await request.post(`${api}/projects`, { headers, data: { name: "Archiv-Projekt", repoUrl: "https://example.test/acme/archiv", scmPlugin: "@quine/plugin-scm-fake" } })).json();
  // Die Aufgaben sollen das Board der anderen Tests nicht füllen: sofort archiviert.
  expect((await request.patch(`${api}/projects/${project.id}/settings`, { headers, data: { "board.archiveAfterDays": 0 } })).ok()).toBe(true);
  // Abgeschlossene Aufgaben per Import: 60 Chat-Aufgaben und zwei Tracker-Aufgaben (Ticket #123 und #124).
  const exported = (id: string, title: string, source: object, at: string, status: string) => {
    return {
      task: {
        id,
        projectId: project.id,
        title,
        body: "x",
        source,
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
  const ticket = (number: number) => ({ kind: "tracker", externalId: `acme/archiv#${number}`, url: `https://example.test/acme/archiv/issues/${number}` });
  const chatTasks = Array.from({ length: 60 }, (_, i) =>
    exported(`e2e-chat-${i + 1}`, `Archivfall ${String(i + 1).padStart(2, "0")}`, { kind: "chat" }, new Date(Date.UTC(2026, 2, 1, 0, i)).toISOString(), "cancelled"),
  );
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
        tasks: [...chatTasks, exported("e2e-ticket-123", "Ticketfall 123", ticket(123), "2026-01-01T10:00:00.000Z", "cancelled"), exported("e2e-ticket-124", "Ticketfall 124", ticket(124), "2026-01-02T10:00:00.000Z", "done")],
      },
    ],
  };
  const preview = await request.post(`${api}/import/preview`, { headers: { ...headers, "content-type": "application/gzip" }, data: gzipSync(JSON.stringify(file)) });
  expect(preview.ok()).toBe(true);
  const { importId } = await preview.json();
  const applied = await request.post(`${api}/import`, { headers, data: { importId, decisions: { projects: { [project.id]: "uebernehmen" } } } });
  expect(applied.ok()).toBe(true);
  expect((await applied.json()).imported.tasks).toBe(62);

  await page.goto("/");
  await page.getByRole("navigation", { name: "Hauptmenü" }).getByRole("link", { name: "Archiv" }).click();
  await expect(page).toHaveURL(/\/tasks$/);
  await expect(page.getByRole("heading", { name: "Archiv" })).toBeVisible();
  // Andere e2e-Tests hinterlassen eigene abgeschlossene Aufgaben: nur das Archiv-Projekt zählen.
  await page.goto(`/tasks?project=${project.id}`);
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
