import { expect, test, type Locator } from "@playwright/test";
import { SERVER_PORT, UI_TOKEN } from "../playwright.config";

let cleanup: (() => Promise<void>) | undefined;
test.afterEach(async () => {
  await cleanup?.();
});

/** Board-Karte bei schmaler Breite: Chips brechen um und bleiben innerhalb der Karte (nichts wird abgeschnitten). */
test("Chips der Board-Karte liegen bei schmaler Breite innerhalb der Karte", async ({ page, request }) => {
  const api = `http://127.0.0.1:${SERVER_PORT}`;
  const headers = { Authorization: `Bearer ${UI_TOKEN}` };
  const project = (await (await request.post(`${api}/api/projects`, { headers, data: { name: "Chip-Projekt", repoUrl: "https://example.test/acme/chips", scmPlugin: "@quine/plugin-scm-fake" } })).json()) as { id: string };
  const task = (await (await request.post(`${api}/api/tasks`, { headers, data: { projectId: project.id, title: "Aufgabe mit Chips" } })).json()) as { id: string };
  cleanup = async () => {
    await request.post(`${api}/api/tasks/${task.id}/cancel`, { headers, data: {} });
  };

  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(`/board?project=${project.id}`);
  const card = page.getByTestId("task-card-wrap").filter({ hasText: "Aufgabe mit Chips" }).first();
  await expect(card).toBeVisible();
  const row = card.getByTestId("card-chip-row");
  await expect(row).toBeVisible();
  await expect(row).toHaveCSS("flex-wrap", "wrap");
  await expect(card.getByTestId("task-status-chip")).toHaveAttribute("title", /.+/);

  await page.evaluate(() => document.fonts.ready);
  for (const chip of await row.locator("> *").all()) await expect(chip).toBeVisible();

  // Warten, bis die Kartengröße in zwei aufeinanderfolgenden Messungen gleich ist.
  let previous = "";
  await expect
    .poll(
      async () => {
        // Re-Render (z. B. Spaltenwechsel bei Statusänderung) gilt als „noch nicht stabil“.
        const m = await measure(card, "Karte").catch(() => undefined);
        const current = m ? `${m.card.right}:${m.card.width}x${m.card.height}` : "";
        const stable = current !== "" && current === previous;
        previous = current;
        return stable;
      },
      { timeout: 5000, intervals: [100] },
    )
    .toBe(true);

  // Je Versuch frisch und atomar messen; ein echter Überlauf bleibt dauerhaft rot.
  await expect(async () => {
    const m = await measure(card, "Karte");
    expect(m.chips.length).toBeGreaterThan(0);
    for (const [i, chip] of m.chips.entries()) {
      expect(chip.right, `Chip ${i} ragt über die Karte`).toBeLessThanOrEqual(m.card.right + 0.5);
    }
  }).toPass({ timeout: 5000 });
});

/**
 * Misst Karte und Chips in einem einzigen Aufruf (ein Layoutstand). Getrennte boundingBox-Aufrufe
 * vergleichen sonst Werte vor und nach einem Scroll des Boards. Fehlendes/leeres Element: klarer Fehlertext.
 */
type Box = { right: number; width: number; height: number };

async function measure(card: Locator, name: string): Promise<{ card: Box; chips: Box[] }> {
  const m = await card.evaluate((el) => {
    const box = (r: DOMRect) => ({ right: r.right, width: r.width, height: r.height });
    const row = el.querySelector('[data-testid="card-chip-row"]');
    const chips = row ? [...row.children].map((x) => box(x.getBoundingClientRect())) : [];
    return { card: box(el.getBoundingClientRect()), chips };
  });
  if (m.card.width === 0 || m.card.height === 0) throw new Error(`Keine Größe für ${name} – Element nicht sichtbar/gerendert`);
  // Ein Chip mit Größe 0 (z. B. nach einem Re-Render ausgeblendet) hätte right = 0 und bestünde die Prüfung still.
  for (const [i, chip] of m.chips.entries()) {
    if (chip.width === 0 || chip.height === 0) throw new Error(`Keine Größe für Chip ${i} von ${name} – Element nicht sichtbar/gerendert`);
  }
  return m;
}
