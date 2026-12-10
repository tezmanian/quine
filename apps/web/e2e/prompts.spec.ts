import { expect, test } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Prompts je Rolle (Entscheidung 0029, Baustein A): Auf der Projektseite (Einstellungen) steht je Rolle der feste Rahmen, der Repo-Teil
 * als Pfad mit Link und ein mehrzeiliges Feld für den Einstellungs-Teil. Speichern, neu laden, Verlauf (wer, wann), Zurücksetzen.
 */
const api = `http://127.0.0.1:${SERVER_PORT}/api`;
const headers = { authorization: `Bearer ${UI_TOKEN}` };

test("Prompt im Projekt eintragen, speichern, Verlauf sehen, leeren", async ({ page, request }) => {
  const project = await (await request.post(`${api}/projects`, { headers, data: { name: "Prompt-Projekt", repoUrl: "https://example.test/acme/prompts", scmPlugin: "@quine/plugin-scm-fake" } })).json();
  await page.goto(`/projects/${project.id}?tab=settings`);

  // Rahmen (lesend) und Repo-Teil mit Link
  await expect(page.getByTestId("prompt-frame-planner")).toContainText("Der Agent plant nur");
  const repo = page.getByTestId("prompt-repo-implementer");
  await expect(repo.getByRole("link", { name: ".quine/prompts/implementer.md" })).toHaveAttribute("href", "https://example.test/acme/prompts/blob/HEAD/.quine/prompts/implementer.md");

  // mehrzeiliges Feld mit Zähler
  const field = page.getByTestId("setting-prompts.planner").locator("textarea");
  await expect(field).toHaveAttribute("maxlength", "8000");
  await field.fill("Plane klein.\nSchreibe Tests.");
  await expect(page.getByTestId("count-prompts.planner")).toContainText("28");
  await page.getByTestId("settings-form").getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByTestId("prompt-history-planner")).toContainText("geändert (28 Zeichen)");
  await page.reload();
  await expect(field).toHaveValue("Plane klein.\nSchreibe Tests.");

  // über die API geprüft: gespeichert und im Verlauf, ohne den Text
  const history = await (await request.get(`${api}/projects/${project.id}/settings/history`, { headers })).json();
  expect(history.entries[0]).toMatchObject({ key: "prompts.planner", action: "set", length: 28 });
  expect(JSON.stringify(history)).not.toContain("Schreibe Tests");

  // Leeren setzt zurück
  await field.fill("");
  await page.getByTestId("settings-form").getByRole("button", { name: "Speichern" }).click();
  await expect(page.getByTestId("prompt-history-planner")).toContainText("zurückgesetzt");
});
