import { expect, test, type Page } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

/**
 * Einstellungen zweimal hintereinander speichern, ohne die Seite neu zu laden: Nach der Server-Aktion setzt React das Formular
 * zurück; die Felder müssen dann die frisch gespeicherten Werte zeigen, sonst geht der zweite Patch ins Leere oder zurück auf den
 * alten Wert. Gilt für die globale Seite und die Projektseite (gleiche Komponente) und für „Zurücksetzen“.
 * Die Specs bleiben auf ein eigenes Projekt (`?project=`) bzw. auf einen eigenen Schlüssel beschränkt.
 */
const api = `http://127.0.0.1:${SERVER_PORT}/api`;
const headers = { authorization: `Bearer ${UI_TOKEN}` };
// Mehrzeiliges Textfeld je Projekt (die Prompts je Rolle stehen seit 0036 B bei den Agenten)
const KEY = "planning.alwaysHuman";

const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const form = (page: Page) => page.getByTestId("settings-form");
const saveButton = (page: Page) => form(page).getByRole("button", { name: "Speichern", exact: true });
const isAction = (r: { request(): { method(): string; headers(): Record<string, string> } }) => r.request().method() === "POST" && "next-action" in r.request().headers();

/**
 * Speichern und auf das Ergebnis des gerade ausgelösten Laufs warten, bevor weiter getippt wird (sonst überschreibt ein verspäteter
 * Neuaufbau die nächste Eingabe). Maßgeblich ist die Herkunftsanzeige: `origin-<key>` zeigt den neuen Wert erst aus dem neuen
 * Server-Stand; `form-ok` kann noch vom vorigen Speichern stammen und reicht allein nicht. Zusätzlich wird die Antwort der
 * Server-Aktion dieses Klicks abgewartet.
 */
const saveAndSettle = async (page: Page, key: string, expected: string) => {
  await expect(saveButton(page)).toBeEnabled();
  const response = page.waitForResponse(isAction);
  await saveButton(page).click();
  await response;
  await expect(page.getByTestId(`origin-${key}`)).toContainText(new RegExp(`gesetzt: ${escape(expected)}(?!\\d)`));
  await expect(saveButton(page)).toBeEnabled();
  await expect(page.getByTestId("form-ok")).toBeVisible();
};

/** „Zurücksetzen“ und warten, bis die Herkunft wieder Standard bzw. „wie global“ zeigt und der Knopf weg ist; erst dann weitertippen. */
const resetAndSettle = async (page: Page, key: string) => {
  const origin = page.getByTestId(`origin-${key}`);
  const response = page.waitForResponse(isAction);
  await origin.getByRole("button", { name: "Zurücksetzen" }).click();
  await response;
  await expect(origin.getByRole("button", { name: "Zurücksetzen" })).toHaveCount(0);
  await expect(origin).toContainText(/Standard: |wie global/);
  await expect(origin).not.toContainText(/in der UI gesetzt|für dieses Projekt gesetzt/);
  await expect(saveButton(page)).toBeEnabled();
};

test("Projekt: speichern, ändern, erneut speichern, zurücksetzen", async ({ page, request }) => {
  const project = await (await request.post(`${api}/projects`, { headers, data: { name: "Resave-Projekt", repoUrl: "https://example.test/acme/resave", scmPlugin: "@quine/plugin-scm-fake" } })).json();
  await page.goto(`/projects/${project.id}?tab=settings&project=${project.id}`);
  const field = page.getByTestId(`setting-${KEY}`).locator("textarea");
  const name = page.locator("#project-name");
  const stored = async () => (await (await request.get(`${api}/projects/${project.id}/settings`, { headers })).json()) as { settings: { key: string; value: unknown }[] };

  await field.fill("Erster Text");
  await name.fill("Resave-Projekt A");
  await saveAndSettle(page, KEY, "Erster Text");
  await expect(page.getByText("Gespeichert", { exact: false }).first()).toBeVisible();
  await expect(field).toHaveValue("Erster Text");
  await expect(name).toHaveValue("Resave-Projekt A");

  // ohne Neuladen ändern und erneut speichern
  await field.fill("Zweiter Text, länger");
  await name.fill("Resave-Projekt B");
  await saveAndSettle(page, KEY, "Zweiter Text, länger");
  await expect(page.getByTestId("count-" + KEY)).toContainText("20");
  await expect.poll(async () => (await (await request.get(`${api}/projects/${project.id}`, { headers })).json()).name).toBe("Resave-Projekt B");
  expect(JSON.stringify(await stored())).toContain("Zweiter Text, länger");
  await expect(field).toHaveValue("Zweiter Text, länger");
  await expect(name).toHaveValue("Resave-Projekt B");

  // Zurücksetzen, danach erneut speichern
  await resetAndSettle(page, KEY);
  await expect(field).toHaveValue("");
  await field.fill("Dritter Text");
  await saveAndSettle(page, KEY, "Dritter Text");
  await expect.poll(async () => JSON.stringify(await stored())).toContain("Dritter Text");
  await expect(field).toHaveValue("Dritter Text");
  await resetAndSettle(page, KEY);
  await expect(field).toHaveValue("");
});

test("global: speichern, ändern, erneut speichern, zurücksetzen", async ({ page, request }) => {
  // worker.concurrency ist kein globaler Wert mehr (gilt je Worker); ein anderer globaler Zahlenwert tut es hier auch
  const GK = "snapshot.retentionDays";
  await page.goto("/settings");
  const field = page.locator(`[id="setting-${GK}"]`);
  const stored = async () => {
    const view = (await (await request.get(`${api}/settings`, { headers })).json()) as { global: Record<string, { ui: unknown }> };
    return String(view.global[GK]?.ui);
  };

  await field.fill("3");
  await saveAndSettle(page, GK, "3");
  await expect.poll(stored).toBe("3");
  await expect(field).toHaveValue("3");
  await field.fill("4");
  await saveAndSettle(page, GK, "4");
  await expect.poll(stored).toBe("4");
  await expect(field).toHaveValue("4");

  await resetAndSettle(page, GK);
  await expect(field).toHaveValue("");
  await field.fill("2");
  await saveAndSettle(page, GK, "2");
  await expect.poll(stored).toBe("2");
  await expect(field).toHaveValue("2");

  // aufräumen: den eigenen Schlüssel wieder zurücksetzen
  await resetAndSettle(page, GK);
  await expect(field).toHaveValue("");
});
