import type { WebSocketRoute } from "@playwright/test";
import { expect, test } from "./fixtures/isolated";
import { SERVER_PORT, UI_TOKEN, WORKER_TOKEN } from "../playwright.config";

/** Eindeutiger Name: Projekte anderer e2e-Tests dürfen nie mit diesem verwechselt werden. */
const NAME = `Smoke-Projekt-${Math.random().toString(36).slice(2, 8)}`;

/**
 * Smoke-Test (Entscheidung 0013, Punkt 5): Projekt anlegen, Aufgabe senden, Plan freigeben, Live-Log sehen, Aufgabe wird
 * `in-review`. Dahinter läuft ein echter Server mit Worker, Fake-Agent und lokalem Git-Remote.
 */
test("von der Aufgabe bis zur Prüfung", async ({ page, request }) => {
  // ---- Projekt: eine Adresse auf einem fremden Host wird vom Server abgelehnt, die Meldung steht in der Oberfläche
  await page.goto("/projects");
  await expect(page.getByRole("heading", { name: "Projekte" })).toBeVisible();
  await page.getByLabel("Name").first().fill(NAME);
  await page.getByLabel("Adresse des Repos").fill("https://evil.test/acme/widgets");
  await page.getByLabel("Stufe").first().selectOption("semi-auto");
  await page.getByRole("button", { name: "Projekt anlegen" }).click();
  await expect(page.getByTestId("form-error")).toContainText("evil.test");

  // ---- Projekt anlegen (Halbautomatisch: Plan wartet auf Freigabe). Nach jeder Aktion setzt React das Formular zurück.
  await page.getByLabel("Name").first().fill(NAME);
  await page.getByLabel("Adresse des Repos").fill("https://example.test/acme/widgets");
  await page.getByLabel("Stufe").first().selectOption("semi-auto");
  await page.getByRole("button", { name: "Projekt anlegen" }).click();
  await expect(page.getByTestId("form-ok")).toContainText("Projekt angelegt");
  await expect(page.getByTestId("project-list")).toContainText(NAME);

  // ---- Aufgabe senden
  await page.goto("/chat");
  // Das Projekt ausdrücklich wählen: andere e2e-Tests legen eigene Projekte an, der Standard (erstes der Liste) wäre dann ein fremdes.
  await page.getByTestId("chat-form").getByLabel("Projekt", { exact: true }).selectOption({ label: NAME });
  await page.getByLabel("Was soll gemacht werden?").fill("Begrüßung einbauen");
  await page.getByLabel("Einzelheiten (optional)").fill("Eine Datei src/hallo.ts mit einer Begrüßung.");
  await page.getByRole("button", { name: "Aufgabe senden" }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("task-title")).toHaveText("Begrüßung einbauen");

  // ---- Der Plan erscheint von selbst (Live-Verbindung mit Ticket), Freigabe
  await expect(page.getByTestId("task-status")).toHaveText("Plan wartet auf Freigabe");
  await expect(page.getByTestId("plan")).toContainText("Eine Begrüßungsdatei anlegen");
  await expect(page.getByTestId("plan")).toContainText("src/hallo.ts anlegen");

  // ---- Ablehnen ohne Grund wird verhindert, mit Grund geht es durch (der Plan wird neu erstellt)
  await page.getByTestId("reject-plan").click();
  await expect(page.getByTestId("reject-missing")).toBeVisible();
  await expect(page.getByTestId("task-status")).toHaveText("Plan wartet auf Freigabe");
  await page.getByLabel("Hinweis oder Ablehnungsgrund").fill("Bitte mit Test");
  await page.getByTestId("reject-plan").click();
  await expect(page.getByTestId("plan-old")).toContainText("abgelehnt");
  await expect(page.getByTestId("task-status")).toHaveText("Plan wartet auf Freigabe");
  await expect(page.getByTestId("approve-plan")).toBeVisible();

  // ---- Freigabe aus der Plan-Karte
  await page.getByTestId("approve-plan").click();

  // ---- Umsetzung: Live-Log zeigt die Meldungen des Agenten
  try {
    await expect(page.getByTestId("live-log")).toContainText("Ich setze den Plan um");
  } catch (error) {
    // Bei Rot den Zustand des Servers mitgeben (Läufe und Aufgaben), statt zu raten
    const state = await Promise.all(["runs", "tasks"].map(async (what) => (await request.get(`http://127.0.0.1:3101/api/${what}`, { headers: { authorization: `Bearer ${UI_TOKEN}` } })).text()));
    throw new Error(`Umsetzung startet nicht: ${String(error)}\nruns: ${state[0]}\ntasks: ${state[1]}`);
  }
  await expect(page.getByTestId("task-status")).toHaveText("In Prüfung");

  // ---- Geänderte Dateien ohne Doppelte (Agent und Worker melden dieselbe Datei), Link zum Pull Request
  await page.getByText("Ganzes Log öffnen").click();
  const files = page.getByTestId("files-build").getByRole("listitem");
  await expect(files).toHaveCount(1);
  await expect(files.first()).toHaveText("src/hallo.ts");
  await expect(page.getByTestId("pr-link")).toContainText(/Pull Request #\d+/);
  await expect(page.getByTestId("live-log")).toContainText("Datei angelegt");

  // ---- Uhrzeiten im Log (seq und at vom Server, Entscheidung 0014)
  await expect(page.getByTestId("log-time").first()).toHaveText(/^[0-9]{2}:[0-9]{2}:[0-9]{2}$/);

  // ---- Reihenfolge: „Letzter Lauf“ in der Hauptspalte (links), „Verlauf“ rechts unter „Details“
  const lastRun = page.getByRole("region", { name: "Letzter Lauf" });
  const timeline = page.getByRole("region", { name: "Verlauf" });
  const details = page.getByRole("region", { name: "Details" });
  const [lr, tl, dt] = await Promise.all([lastRun.boundingBox(), timeline.boundingBox(), details.boundingBox()]);
  expect(lr && tl && dt).toBeTruthy();
  expect(lr!.x).toBeLessThan(tl!.x);
  expect(tl!.x).toBeCloseTo(dt!.x, 0);
  expect(tl!.y).toBeGreaterThan(dt!.y);

  // ---- Die Box hat eine feste Höhe und eine eigene Scrollleiste; die Seite scrollt nicht mit.
  // Neue Zeilen kommen echt über den Live-Kanal: Der WebSocket läuft über den echten Server, `routeWebSocket` schickt
  // zusätzlich `run.event`-Nachrichten an die Seite (der Server nimmt nach Laufende keine Ereignisse mehr an).
  const box = page.getByTestId("last-run");
  await expect(box).toHaveAttribute("role", "log");
  await expect(box).toHaveCSS("overflow-y", "auto");
  const sockets: WebSocketRoute[] = [];
  await page.routeWebSocket(/\/events(\?|$)/, (ws) => {
    ws.connectToServer(); // alles zwischen Seite und Server durchreichen
    sockets.push(ws);
  });
  const [historyRequest] = await Promise.all([page.waitForRequest(/\/api\/runs\/[^/]+\/events/), page.reload()]);
  const runId = /\/api\/runs\/([^/]+)\/events/.exec(historyRequest.url())![1]!;
  await expect(box).toContainText("Ich setze den Plan um");
  await expect.poll(() => sockets.length).toBeGreaterThan(0);
  let seq = 100000; // deutlich über dem Verlauf
  const send = async (count: number, label: string): Promise<void> => {
    for (let i = 0; i < count; i++) {
      seq += 1;
      const msg = { type: "run.event", runId, seq, at: new Date().toISOString(), event: { type: "message", text: `${label} ${seq}` } };
      sockets.at(-1)!.send(JSON.stringify(msg));
    }
    await expect(box).toContainText(`${label} ${seq}`);
  };
  const metrics = () => box.evaluate((el) => ({ top: el.scrollTop, gap: el.scrollHeight - el.clientHeight - el.scrollTop, overflow: el.scrollHeight > el.clientHeight }));
  const height = (await box.boundingBox())!.height;
  const pageY = await page.evaluate(() => window.scrollY);

  // Fall A: unten – die Box scrollt selbst mit, „Zum Ende“ bleibt aus, die Seite bleibt stehen
  await box.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await send(60, "Unten");
  await expect.poll(async () => (await metrics()).gap).toBeLessThanOrEqual(2);
  expect((await metrics()).overflow).toBe(true);
  await expect(page.getByTestId("log-to-end")).toBeHidden();
  expect((await box.boundingBox())!.height).toBe(height);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageY);

  // Fall B: hochgescrollt – nichts reißt die Box weg, „Zum Ende“ erscheint, die Seite bleibt stehen
  // Das Scroll-Ereignis kommt erst im nächsten Frame; erst danach darf der Browser „nicht unten“ kennen, sonst läuft
  // das Mitscrollen bei sofort eintreffenden Zeilen noch einmal an.
  await box.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        el.scrollTop = 0;
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
  await send(30, "Oben");
  await expect(page.getByTestId("log-to-end")).toBeVisible();
  expect((await metrics()).top).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageY);
  await page.getByTestId("log-to-end").click();
  await expect(page.getByTestId("log-to-end")).toBeHidden();
  expect((await metrics()).gap).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => window.scrollY)).toBe(pageY);

  // danach wird wieder automatisch mitgescrollt
  await send(1, "Wieder unten");
  await expect.poll(async () => (await metrics()).gap).toBeLessThanOrEqual(2);
  await expect(page.getByTestId("log-to-end")).toBeHidden();
  expect(await page.evaluate(() => window.scrollY)).toBe(pageY);

  // ---- Schmales Fenster: eine Spalte, Reihenfolge Plan, Letzter Lauf, Ergebnisse/Details, Verlauf
  await page.setViewportSize({ width: 600, height: 800 });
  const ys = await Promise.all([lastRun.boundingBox(), details.boundingBox(), timeline.boundingBox()]);
  expect(ys[0]!.y).toBeLessThan(ys[1]!.y);
  expect(ys[1]!.y).toBeLessThan(ys[2]!.y);
  await page.setViewportSize({ width: 1280, height: 720 });

  // ---- Nach dem Neuladen steht der Verlauf noch da (Verlauf vom Server)
  await page.reload();
  await expect(page.getByTestId("live-log")).toContainText("Ich setze den Plan um");
  await expect(page.getByTestId("live-log")).toContainText("Ich sehe mir das Projekt an");

  // ---- Board: die Aufgabe steht in der Spalte „In Prüfung“
  await page.goto("/board");
  await expect(page.getByTestId("column-in-review")).toContainText("Begrüßung einbauen");
  await expect(page.getByTestId("column-in-review")).toContainText(/PR #\d+/);

  // ---- Cockpit: die Startseite zeigt die Bereiche; die Aufgabe wartet dort auf den Merge
  await page.goto("/");
  await expect(page.getByTestId("cockpit-needs-you")).toContainText("Begrüßung einbauen");
  await expect(page.getByTestId("cockpit-stats")).toBeVisible();
  await page.goto("/board");

  // ---- Seitenleiste mit Hauptmenü auf Board und Aufgabenseite (Board ist aktiv, auch auf der Aufgabenseite)
  const menu = page.getByRole("navigation", { name: "Hauptmenü" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("worker-usage")).toContainText("Worker:");
  await page.getByTestId("task-card").first().click(); // die ganze Karte ist der Link
  await expect(page).toHaveURL(/\/tasks\//);
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("link", { name: "Board" })).toHaveAttribute("aria-current", "page");

  // ---- Projektauswahl setzt ?project=<id>, „Alle Projekte“ entfernt es
  await page.goto("/");
  const select = page.getByTestId("project-select");
  await select.selectOption({ label: NAME });
  await expect(page).toHaveURL(/[?&]project=/);
  await select.selectOption({ label: "Alle Projekte" });
  await expect(page).not.toHaveURL(/project=/);

  // ---- Das UI-Token gelangt nie in den Browser
  const html = await page.content();
  expect(html).not.toContain(UI_TOKEN);
});

test("Plugins: Liste, Bearbeiten, Formular aus dem Schema", async ({ page }) => {
  await page.goto("/plugins");
  await expect(page.getByRole("heading", { name: "Plugins" })).toBeVisible();
  const row = page.locator("[data-plugin='@quine/plugin-scm-fake']");
  await expect(row).toBeVisible();
  await row.getByRole("link", { name: "Bearbeiten" }).click();
  await expect(page).toHaveURL(/\/plugins\/%40quine\/plugin-scm-fake$/);
  const form = page.getByTestId("plugin-config-@quine/plugin-scm-fake");
  await form.getByLabel("defaultBase").fill("develop");
  await form.getByRole("button", { name: "Speichern" }).click();
  await expect(form.getByTestId("form-ok")).toContainText("Gespeichert");
  expect(await page.content()).not.toContain(UI_TOKEN);
});

test("/login zeigt keine Seitenleiste und liefert keine Daten aus", async ({ request }) => {
  const res = await request.get("/login");
  const html = await res.text();
  expect(html).not.toContain("Smoke-Projekt");
  // Der Sprachkatalog im Seitenquelltext enthält Texte wie „Worker: …“; geprüft wird die Seitenleiste selbst.
  expect(html).not.toContain("data-testid=\"sidebar\"");
  expect(html).not.toContain("data-testid=\"worker-usage\"");
  expect(html).not.toContain(UI_TOKEN);
});

test("schmales Fenster: Menü per Tastatur öffnen und mit Escape schließen", async ({ page }) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await page.goto("/");
  const toggle = page.getByRole("button", { name: "Menü" });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("navigation", { name: "Hauptmenü" })).toBeHidden();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("navigation", { name: "Hauptmenü" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("navigation", { name: "Hauptmenü" })).toBeHidden();
});

test("Worker: Panel in der Seitenleiste per Klick und Tastatur, Escape schließt, Link zur Aufgabe, Seite /workers", async ({ page, request }) => {
  // ---- Eine Aufgabe mit eindeutigem Titel (Projekt „E2E-Projekt“ aus dem ersten Test)
  const title = `Worker-Sicht ${Date.now()}`;
  await page.goto("/chat");
  await page.getByLabel("Was soll gemacht werden?").fill(title);
  await page.getByRole("button", { name: "Aufgabe senden" }).click();
  await expect(page).toHaveURL(/\/tasks\/[0-9a-f-]{36}$/);
  await expect(page.getByTestId("task-title")).toHaveText(title);
  const taskId = /\/tasks\/([0-9a-f-]{36})$/.exec(page.url())?.[1] ?? "";

  // ---- Ein fester Fake-Worker mit einem Job auf dieser Aufgabe (eigene workerId, der echte Worker überschreibt ihn nicht)
  const report = (jobs: unknown[]) => ({
    headers: { authorization: `Bearer ${WORKER_TOKEN}` },
    data: {
      workerId: "worker-e2e-fake",
      effective: { "worker.concurrency": { value: 1, source: "default" }, "agent.timeoutMs": { value: 600000, source: "default" } },
      jobs,
    },
  });
  const res = await request.post(
    `http://127.0.0.1:${SERVER_PORT}/worker/settings`,
    report([{ jobId: "e2e-fake-job", runId: "e2e-fake-run", taskId, kind: "plan", startedAt: new Date().toISOString() }]),
  );
  expect(res.ok()).toBe(true);

  // ---- Panel: Klick, Escape, Tastatur
  await page.goto("/");
  const toggle = page.getByTestId("worker-usage");
  await expect(toggle).toContainText(/Worker: \d+ von \d+ Plätzen belegt/);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByTestId("worker-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("worker-panel")).toBeHidden();
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter"); // per Tastatur öffnen
  const panel = page.getByTestId("worker-panel");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("worker-e2e-fake");

  // ---- Der Link führt zur Aufgabe
  // Nur in der Zeile des Fake-Workers suchen: Der echte Worker plant die neue Aufgabe womöglich gerade und meldet sie auch.
  const link = panel.getByTestId("worker-row-worker-e2e-fake").getByTestId("worker-job-link").filter({ hasText: title });
  await expect(link).toBeVisible();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/tasks/${taskId}$`));
  await expect(page.getByTestId("task-title")).toHaveText(title);

  // ---- „Alle Worker“ führt zu /workers
  await page.goto("/");
  await toggle.click();
  await page.getByTestId("worker-panel-all").click();
  await expect(page).toHaveURL(/\/workers$/);

  // ---- Seite /workers: derselbe Job samt Link
  await expect(page.getByRole("heading", { name: "Worker" })).toBeVisible();
  await expect(page.getByTestId("workers-list")).toContainText("worker-e2e-fake");
  // Nur die Zeile des Fake-Workers prüfen: Der echte Worker kann dieselbe Aufgabe ebenfalls melden (zwei Links in der Liste).
  const row = page.getByTestId("worker-worker-e2e-fake");
  await expect(row.getByRole("link", { name: new RegExp(title) })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Hauptmenü" }).getByRole("link", { name: "Einstellungen" })).toHaveAttribute("aria-current", "page");

  // ---- Kapazität je Worker: Feld „Gleichzeitige Jobs“ mit Quelle, speichern, zurücksetzen
  await expect(row.getByTestId("worker-concurrency-effective")).toContainText("Wirksam: 1 (Standard)");
  await expect(row.getByTestId("worker-random-id")).toHaveCount(0); // feste Kennung: kein Hinweis
  await row.getByLabel("Gleichzeitige Jobs").fill("3");
  await row.getByRole("button", { name: "Speichern" }).click();
  await expect(row.getByTestId("worker-concurrency-effective")).toContainText("Wirksam: 3 (UI dieses Workers)");
  await expect(row.getByTestId("form-ok")).toContainText("Gespeichert");
  await row.getByTestId("worker-concurrency-reset").click();
  await expect(row.getByTestId("form-ok")).toContainText("Zurückgesetzt");
  await expect(row.getByTestId("worker-concurrency-effective")).toContainText("Wirksam: 1 (Standard)");

  // ---- Die globalen Einstellungen haben das Feld nicht mehr, aber den Link auf /workers
  await page.goto("/settings");
  await expect(page.getByLabel("Gleichzeitige Jobs")).toHaveCount(0);
  await expect(page.getByTestId("settings-workers-link")).toHaveAttribute("href", "/workers");

  // ---- Fake-Worker ohne Jobs erneut melden, damit er die Zählung nicht dauerhaft belegt
  await request.post(`http://127.0.0.1:${SERVER_PORT}/worker/settings`, report([]));
});
