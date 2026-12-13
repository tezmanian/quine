import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { ProjectQualityView, QualityView } from "@/lib/types";

vi.mock("@/i18n/server", async () => {
  const { tDe: t } = await import("./helpers/i18n");
  return { getT: async () => ({ t, locale: "de", format: {} }) };
});
const history = vi.hoisted(() => ({ value: undefined as ProjectQualityView | undefined, fail: false }));
vi.mock("@/lib/api", () => ({ getProjectQuality: async () => (history.fail ? Promise.reject(new Error("nein")) : history.value) }));

const { QualityScorecard, ProjectQualityHistory } = await import("@/components/quality-scorecard");
const html = async (node: Promise<unknown>): Promise<string> => renderToStaticMarkup((await node) as never);

const view: QualityView = {
  head: "abcdef0123456789",
  health: 50,
  checks: [
    { id: "lint", level: "block", status: "red", value: 9, previous: 5, detail: "4 neue Warnungen" },
    { id: "coverage", level: "warn", status: "green", value: 80, previous: 80 },
    { id: "audit", level: "warn", status: "skipped" },
    { id: "docs", level: "warn", status: "red", value: 1, detail: "Pakete ohne Doku" },
  ],
};

describe("Qualitäts-Scorecard auf der Aufgabenseite", () => {
  it("zeigt nichts ohne Ergebnis", async () => {
    expect(await html(QualityScorecard({ quality: undefined }))).toBe("");
    expect(await html(QualityScorecard({ quality: { head: "a", checks: [] } }))).toBe("");
  });

  it("Ampel je Prüfung mit alt → neu, Stufe als Chip und Gesundheitswert", async () => {
    const out = await html(QualityScorecard({ quality: view }));
    expect(out).toContain('data-testid="quality-scorecard"');
    expect(out).toContain("Gesundheitswert 50 %");
    expect(out).toMatch(/data-testid="quality-check-lint" data-light="red"/);
    expect(out).toMatch(/data-testid="quality-check-coverage" data-light="green"/);
    expect(out).toMatch(/data-testid="quality-check-audit" data-light="grey"/);
    expect(out).toMatch(/data-testid="quality-check-docs" data-light="yellow"/);
    expect(out).toContain("5 → 9");
    expect(out).toContain("blockiert den Merge");
    expect(out.indexOf("quality-check-coverage")).toBeLessThan(out.indexOf("quality-check-lint"));
    expect(out).toContain("abcdef012345");
  });

  it("ohne Gesundheitswert: Hinweis", async () => {
    expect(await html(QualityScorecard({ quality: { head: "a".repeat(40), checks: [{ id: "lint", level: "warn", status: "skipped" }] } }))).toContain("Noch kein Gesundheitswert");
  });
});

describe("Verlauf auf der Projektseite", () => {
  it("aus oder Fehler: nichts", async () => {
    history.fail = false;
    history.value = { projectId: "p", enabled: false, days: [] };
    expect(await html(ProjectQualityHistory({ projectId: "p" }))).toBe("");
    history.fail = true;
    expect(await html(ProjectQualityHistory({ projectId: "p" }))).toBe("");
  });

  it("an: aktueller Wert und Linie; ohne Messwerte: Hinweis", async () => {
    history.fail = false;
    history.value = { projectId: "p", enabled: true, days: [{ date: "2026-12-11", health: 60 }, { date: "2026-12-12", health: 80 }], current: 80 };
    const out = await html(ProjectQualityHistory({ projectId: "p" }));
    expect(out).toContain("Aktuell: 80 %");
    expect(out).toContain("<polyline");
    history.value = { projectId: "p", enabled: true, days: [] };
    expect(await html(ProjectQualityHistory({ projectId: "p" }))).toContain("quality-history-empty");
  });
});
