import { expect, test } from "./fixtures/isolated";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Reiter „Agenten“ im Projekt und Seite „Agenten-Standards“ (Entscheidung 0036, Baustein B): Rollen-Karten, Agent anlegen,
 * Feld überschreiben (angepasst), zurück auf Standard, Reihenfolge, Standards ändern.
 */
const api = `http://127.0.0.1:${SERVER_PORT}/api`;
const headers = { authorization: `Bearer ${UI_TOKEN}` };

test("Agenten im Projekt: Karten, neuer Reviewer, angepasst und zurück auf Standard", async ({ page, request }) => {
  const project = await (await request.post(`${api}/projects`, { headers, data: { name: "Agenten-Projekt", repoUrl: "https://example.test/acme/agenten", scmPlugin: "@quine/plugin-scm-fake" } })).json();
  await page.goto(`/projects/${project.id}?tab=agents`);
  await expect(page.getByTestId("agents-board")).toBeVisible();
  await expect(page.getByTestId("agents-inherited")).toBeVisible();
  await expect(page.getByTestId("role-card-reviewer")).toBeVisible();
  await expect(page.getByTestId("agent-badge-planner")).toHaveText("Standard");

  // Mehrere parallele Reviewer brauchen je einen Schwerpunkt: zuerst der vorhandene Reviewer
  await page.getByTestId("agent-edit-reviewer").click();
  await page.getByLabel(/^Schwerpunkt/).fill("Code");
  await page.getByTestId("agent-save").click();
  await expect(page.getByTestId("form-ok")).toBeVisible();
  await page.goto(`/projects/${project.id}?tab=agents`);

  // Neuer Reviewer mit Schwerpunkt
  await page.getByTestId("agent-add-reviewer").click();
  await expect(page.getByTestId("agent-form")).toBeVisible();
  await page.getByLabel("Kennung").fill("sicherheit");
  await page.getByLabel("Name", { exact: true }).fill("Sicherheit");
  await page.getByLabel(/^Schwerpunkt/).fill("Sicherheit");
  await page.getByTestId("agent-save").click();
  await expect(page).toHaveURL(/agent=sicherheit/);

  // Zurück zur Liste: der Agent steht in der Rolle
  await page.goto(`/projects/${project.id}?tab=agents`);
  await expect(page.getByTestId("agent-row-sicherheit")).toBeVisible();

  // Modell überschreiben → angepasst; zurück auf Standard → erbt wieder
  await page.getByTestId("agent-edit-reviewer").click();
  await page.getByLabel("Modell").fill("claude-opus-4-1");
  await page.getByTestId("agent-save").click();
  await expect(page.getByTestId("form-ok")).toBeVisible();
  await expect(page.getByTestId("custom-model")).toBeVisible();
  await page.getByTestId("reset-model").click();
  await expect(page.getByTestId("inherits-model")).toBeVisible();

  // Rollenteil nur lesend
  await expect(page.getByTestId("role-part")).toContainText("review.json");
  await expect(page.getByTestId("role-part-frame")).toContainText("review.json");

  // Verlauf aufklappen: die Änderungen des Modells stehen darin (nach Neuladen, damit der Stand vom Server kommt)
  await page.reload();
  await page.getByTestId("agent-history").locator("summary").click();
  await expect(page.getByTestId("agent-history-list")).toContainText("Modell");
  await expect(page.getByTestId("agent-history-list")).toContainText("claude-opus-4-1");
});

test("Seite „Agenten-Standards“: erreichbar über die Einstellungen", async ({ page }) => {
  await page.goto("/settings");
  await page.getByTestId("settings-nav").getByRole("link", { name: "Agenten-Standards" }).click();
  await expect(page).toHaveURL(/\/admin\/agents$/);
  await expect(page.getByTestId("agent-defaults")).toBeVisible();
  await expect(page.getByTestId("defaults-card-planner")).toBeVisible();
});
