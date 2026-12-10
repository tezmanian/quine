// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { PlanReviewPanel } from "@/components/plan-review-panel";
import { PlanningLimit } from "@/components/planning-limit";
import { entryPassed, parseCount, planningLimits, reviewsByRound } from "@/lib/plan-review";
import { phaseLabel, PHASES } from "@/lib/status";
import type { PlanReviewEntry, PlanReviewView } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (over: Partial<PlanReviewEntry>): PlanReviewEntry => ({ round: 1, critic: 1, findings: [], requiresHuman: false, at: "2026-12-10T10:00:00Z", ...over });
const view = (over: Partial<PlanReviewView>): PlanReviewView => ({ planId: "p1", status: "done", round: 1, maxRounds: 2, critics: 2, threshold: 85, humanReasons: [], reviews: [], ...over });

describe("Planung mit Prüfern: Hilfen", () => {
  it("Obergrenze: critics × (maxRounds + 1), Planer-Läufe nur mit Prüfern", () => {
    expect(planningLimits(3, 3)).toEqual({ critics: 3, reviewRuns: 12, planRuns: 3 });
    expect(planningLimits(2, 1)).toEqual({ critics: 2, reviewRuns: 4, planRuns: 1 });
    expect(planningLimits(0, 3)).toEqual({ critics: 0, reviewRuns: 0, planRuns: 0 });
  });
  it("Eingabe: leer oder ungültig = Rückfall", () => {
    expect(parseCount("", 1)).toBe(1);
    expect(parseCount("x", 1)).toBe(1);
    expect(parseCount(" 2 ", 1)).toBe(2);
  });
  it("bestanden: Punkte ≥ Schwelle, kein wichtiger Befund, kein Mensch nötig; ohne Punkte nie", () => {
    expect(entryPassed(entry({ score: 85 }), 85)).toBe(true);
    expect(entryPassed(entry({ score: 84 }), 85)).toBe(false);
    expect(entryPassed(entry({ score: 99, findings: [{ severity: "important", file: "", reason: "x" }] }), 85)).toBe(false);
    expect(entryPassed(entry({ score: 99, findings: [{ severity: "minor", file: "", reason: "x" }] }), 85)).toBe(true);
    expect(entryPassed(entry({ score: 99, requiresHuman: true }), 85)).toBe(false);
    expect(entryPassed(entry({}), 0)).toBe(false);
  });
  it("Runden aufsteigend, Prüfer sortiert", () => {
    const v = view({ reviews: [entry({ round: 2, critic: 1 }), entry({ round: 1, critic: 2 }), entry({ round: 1, critic: 1 })] });
    expect(reviewsByRound(v).map((r) => [r.round, r.entries.map((e) => e.critic)])).toEqual([[1, [1, 2]], [2, [1]]]);
  });
  it("Phase plan-review hat Beschriftung in beiden Sprachen", () => {
    expect(PHASES).toContain("plan-review");
    expect(phaseLabel("plan-review", tDe)).toBe("Planprüfung");
    expect(phaseLabel("plan-review", tEn)).toBe("Plan review");
  });
});

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const render = (el: ReactElement, locale: "de" | "en" = "de"): void => {
  act(() => root.render(createElement(I18nProvider, { locale, catalog: getCatalog(locale), children: el })));
};
const text = (id: string): string => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";

describe("Plan-Karte: Bewertungen", () => {
  it("zeigt Punkte, Befunde mit Gewicht und Datei:Zeile; Fremdtext bleibt Text", () => {
    const evil = '<img src=x onerror="alert(1)">';
    render(
      createElement(PlanReviewPanel, {
        review: view({
          outcome: "human",
          humanReasons: ["Datei AGENTS.md passt auf „Immer von Menschen prüfen“"],
          reviews: [
            entry({ critic: 1, focus: "Sicherheit", score: 90 }),
            entry({ critic: 2, score: 60, findings: [{ severity: "important", file: "apps/a.ts", line: 3, reason: evil }, { severity: "minor", file: "", reason: "klein" }] }),
          ],
        }),
      }),
    );
    expect(host.querySelectorAll('[data-testid="plan-review-entry"]')).toHaveLength(2);
    expect(host.textContent).toContain("90 von 100 (Schwelle 85)");
    expect(host.textContent).toContain("Prüfer 1 (Sicherheit)");
    expect(host.textContent).toContain("wichtig");
    expect(host.textContent).toContain("apps/a.ts:3:");
    expect(host.textContent).toContain(evil);
    expect(host.querySelector("img")).toBeNull();
    expect(text("plan-review-outcome")).toContain("Mensch nötig, weil: Datei AGENTS.md");
  });

  it("freigegeben durch Prüfer; Laufstatus bei laufender Prüfung; ohne Punkte „keine Bewertung“", () => {
    render(createElement(PlanReviewPanel, { review: view({ outcome: "auto-approved", reviews: [entry({ score: 95 })] }) }));
    expect(text("plan-review-outcome")).toBe("freigegeben durch Prüfer");
    render(createElement(PlanReviewPanel, { review: view({ status: "reviewing", round: 2, reviews: [entry({ notice: "Lauf fehlgeschlagen" })] }) }));
    expect(text("plan-review-status")).toBe("Prüfung läuft, Runde 2 von 2");
    expect(host.textContent).toContain("keine Bewertung");
    expect(host.textContent).toContain("nicht bestanden");
    render(createElement(PlanReviewPanel, { review: view({ status: "reviewing", round: 1, reviews: [] }) }), "en");
    expect(text("plan-review-status")).toBe("Review in progress, round 1 of 2");
  });
});

describe("Einstellungen: Obergrenze an Läufen", () => {
  it("rechnet aus den Werten und folgt den Eingaben im Formular", () => {
    render(
      createElement("form", null, createElement("input", { name: "planning.critics", defaultValue: "2" }), createElement("input", { name: "planning.maxRounds", defaultValue: "1" }), createElement(PlanningLimit, { critics: "2", maxRounds: "1" })),
    );
    expect(text("planning-limit")).toBe("Höchstens 4 Prüfläufe je Aufgabe (2 × (1 + 1)); bei Überarbeitungen kommen bis zu 1 Planer-Läufe dazu.");
    const input = host.querySelector<HTMLInputElement>('input[name="planning.critics"]')!;
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "3");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(text("planning-limit")).toContain("Höchstens 6 Prüfläufe");
    act(() => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      set.call(input, "0");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(text("planning-limit")).toContain("Prüfer aus");
  });
});
void vi;
