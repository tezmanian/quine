import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

let cleanup: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await cleanup?.();
});

/** Cockpit: lädt, der Projektfilter wirkt, das Board liegt unter /board, alte Board-Adressen leiten dorthin. */
test("Cockpit lädt, Projektfilter wirkt, Board unter /board", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };

  await page.goto("/projects");
  await page.getByLabel("Name").first().fill("Cockpit-Projekt");
  await page.getByLabel("Adresse des Repos").fill("https://example.test/acme/cockpit");
  await page.getByRole("button", { name: "Projekt anlegen" }).click();
  await expect(page.getByTestId("project-list")).toContainText("Cockpit-Projekt");
  const projects = (await (await request.get(`${api}/api/projects`, { headers })).json()) as { id: string; name: string }[];
  const projectId = projects.find((p) => p.name === "Cockpit-Projekt")?.id;
  expect(projectId).toBeTruthy();
  const task = (await (await request.post(`${api}/api/tasks`, { headers, data: { projectId, title: "Cockpit-Aufgabe" } })).json()) as { id: string };
  cleanup = async () => {
    await request.post(`${api}/api/tasks/${task.id}/cancel`, { headers, data: {} });
  };

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Cockpit" })).toBeVisible();
  await expect(page.getByTestId("cockpit-stats")).toBeVisible();
  await expect(page.getByTestId("cockpit-sections")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Hauptmenü" }).getByRole("link", { name: "Cockpit" })).toHaveAttribute("aria-current", "page");

  // Projektfilter: nur dieses Projekt, die Aufgabe steht je nach Stand in einem der Bereiche (genau einmal)
  await page.goto(`/?project=${projectId}`);
  await expect(page.getByTestId("cockpit-item").filter({ hasText: "Cockpit-Aufgabe" })).toHaveCount(1);
  await expect(page.getByTestId("cockpit-item")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "Cockpit" })).toBeVisible();

  // Board unter /board; alte Adressen mit Board-Filtern leiten dorthin
  await page.goto(`/board?project=${projectId}`);
  await expect(page.getByTestId("board")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Hauptmenü" }).getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
  await page.goto(`/?project=${projectId}&filter=tickets`);
  await expect(page).toHaveURL(new RegExp(`/board\\?project=${projectId}&filter=tickets$`));
  await expect(page.getByTestId("board")).toBeVisible();
});
