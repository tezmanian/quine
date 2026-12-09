import { readFileSync } from "node:fs";
import { gunzipSync, gzipSync } from "node:zlib";
import { expect, test } from "./fixtures/isolated";

/**
 * Smoke-Test Import/Export (Entscheidung 0024, Web-UI): Projekt anlegen, über das Formular exportieren (Download), „nichts
 * ausgewählt“ zeigt eine Meldung, die Datei wieder hochladen, Vorschau mit Warnungen prüfen, entscheiden, importieren, Bericht.
 * Hinweis: Ein Reverse-Proxy vor der Web-UI braucht für den Upload eine Grenze von mindestens 200 MB.
 */
test("Export als Download, Import mit Vorschau und Bericht", async ({ page }, testInfo) => {
  const name = "Umzug-Projekt";

  // ---- Projekt anlegen
  await page.goto("/projects");
  await page.getByLabel("Name").first().fill(name);
  await page.getByLabel("Adresse des Repos").fill("https://example.test/acme/umzug");
  await page.getByRole("button", { name: "Projekt anlegen" }).click();
  await expect(page.getByTestId("project-list")).toContainText(name);

  // ---- Menüpunkt unter Einstellungen
  await page.goto("/settings");
  await page.getByTestId("settings-nav").getByRole("link", { name: "Import/Export" }).click();
  await expect(page).toHaveURL(/\/admin\/transfer$/);
  await expect(page.getByRole("heading", { name: "Import/Export" })).toBeVisible();

  // ---- Nichts ausgewählt: Meldung auf der Seite, kein Download
  await page.getByTestId("export-submit").click();
  await expect(page).toHaveURL(/exportError=nothing_selected/);
  await expect(page.getByTestId("export-error")).toContainText("Nichts ausgewählt");
  await page.goto("/admin/transfer"); // ohne den Fehlercode in der Adresse weiter

  // ---- Export: Haken setzen, Download
  await page.getByLabel(`Projekt ${name}`, { exact: true }).check();
  await page.getByLabel(`${name}: mit Aufgaben`, { exact: true }).check();
  await page.getByLabel("Globale Einstellungen").check();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-submit").click()]);
  expect(download.suggestedFilename()).toMatch(/^quine-export-\d{4}-\d{2}-\d{2}\.json\.gz$/);
  const saved = testInfo.outputPath("export.json.gz");
  await download.saveAs(saved);
  await expect(page).toHaveURL(/\/admin\/transfer$/); // die Seite bleibt
  const file = JSON.parse(gunzipSync(readFileSync(saved)).toString("utf8")) as { format: string; projects: { project: { name: string; trackerPlugin?: string } }[] };
  expect(file.format).toBe("quine-export");
  expect(file.projects.map((p) => p.project.name)).toContain(name);

  // ---- Import der Datei: das Projekt gibt es schon
  await page.getByTestId("import-file").setInputFiles(saved);
  await expect(page.getByTestId("import-preview")).toBeVisible();
  const row = page.getByTestId(`row-project-${name}`);
  await expect(row).toContainText("Existiert schon");
  await expect(row.getByLabel(`Entscheidung für Projekt ${name}`)).toHaveValue("ueberspringen");
  await expect(page.getByTestId("row-global")).toBeVisible();

  // ---- Eine abgewandelte Datei mit einem Tracker-Plugin, das hier fehlt: Warnungen im Kasten
  for (const p of file.projects) if (p.project.name === name) p.project.trackerPlugin = "@quine/plugin-tracker-fehlt";
  await page.getByTestId("import-file").setInputFiles({ name: "quine-export-test.json.gz", mimeType: "application/gzip", buffer: gzipSync(Buffer.from(JSON.stringify(file))) });
  const warnings = page.getByTestId("import-warnings");
  await expect(warnings).toBeVisible();
  await expect(warnings).toContainText("Quelle danach stoppen oder dort die Ticket-Annahme abschalten (QUINE_INTAKE_POLL_MS=0)");
  await expect(warnings).toContainText("Plugins fehlen");
  await expect(page.getByTestId(`row-project-${name}`)).toContainText("Existiert schon");

  // ---- Entscheiden und importieren: Einstellungen überschreiben, danach der Bericht
  await page.getByLabel(`Entscheidung für Projekt ${name}`).selectOption("einstellungen-ueberschreiben");
  await page.getByLabel("Entscheidung für globale Einstellungen").selectOption("ja");
  await expect(page.getByTestId("import-summary")).toContainText("1 Einstellungen überschreiben");
  await page.getByTestId("import-submit").click();
  const report = page.getByTestId("import-report");
  await expect(report).toContainText("Import abgeschlossen");
  await expect(report).toContainText("Übersprungen");
});
