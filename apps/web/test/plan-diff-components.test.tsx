import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { CurrentUserProvider } from "@/components/current-user";
import type { PlanReviewView, PlanVariant } from "@/lib/types";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ approvePlan: vi.fn() }));

const { PlanCompare } = await import("@/components/plan-diff");
const { PlanVariantsCompare } = await import("@/components/plan-variants-compare");
const { PlanVariantsPanel } = await import("@/components/plan-variants-panel");

const content = (summary: string, steps: string[]) => ({ summary, steps, files: ["src/a.ts"], tests: ["t"], risks: ["r"] });
const variant = (n: number, over: Partial<PlanVariant> = {}): PlanVariant => ({ planId: `plan-v${n}`, variant: n, number: n, agent: `p${n}`, name: `Planer ${n}`, focus: "", plan: content(`Zusammenfassung ${n}`, ["Schritt"]), chosen: false, ...over });
const view = (variants: PlanVariant[]): PlanReviewView => ({
  planId: "plan-v1",
  status: "done",
  round: 1,
  maxRounds: 1,
  critics: 1,
  threshold: 85,
  humanReasons: [],
  reviews: [{ round: 1, variant: 2, critic: 1, score: 92, findings: [{ severity: "important", file: "src/b.ts", line: 4, reason: "Lücke" }], requiresHuman: false, at: "2026-12-10T10:00:00Z" }],
  variants,
});
const wrap = (node: ReactElement): string => renderToStaticMarkup(createElement(I18nProvider, { locale: "de", catalog: catalogWithFallback("de"), children: createElement(CurrentUserProvider, { user: { actions: { decidePlan: true } }, children: node }) }));

describe("PlanCompare", () => {
  it("ohne Vorgänger nichts, mit Vorgänger die Auswahl", () => {
    expect(wrap(createElement(PlanCompare, { previous: undefined, previousNumber: 0, current: content("a", []) }))).toBe("");
    const html = wrap(createElement(PlanCompare, { previous: content("a", ["x"]), previousNumber: 1, current: content("b", ["x"]) }));
    expect(html).toContain("Vergleichen mit Plan 1");
    expect(html).toContain("unverändert");
  });
  it("Diff-Zeilen als Text, HTML wird nicht interpretiert", () => {
    const html = wrap(createElement(PlanCompare, { previous: content("a", ["x"]), previousNumber: 1, current: content("<b>neu</b>", ["x"]) }));
    expect(html).toContain("&lt;b&gt;neu&lt;/b&gt;");
    expect(html).not.toContain("<b>neu");
    expect(html).toContain('data-kind="added"');
    expect(html).toContain('data-kind="removed"');
    expect(html).toContain("+1 / −1");
  });
});

describe("Varianten nebeneinander", () => {
  it("Spalten mit Rang, Punkten, Befunden; Diff gegen die Basis", () => {
    const vs = [variant(2, { rank: 1, score: 92, passed: true }), variant(1, { rank: 2, score: 70, passed: false })];
    const html = wrap(createElement(PlanVariantsCompare, { variants: vs, review: view(vs) }));
    expect(html.match(/data-testid="plan-variant-column"/g)).toHaveLength(2);
    expect(html).toContain("Platz 1");
    expect(html).toContain("Ø 92 Punkte");
    expect(html).toContain("src/b.ts:4:");
    expect(html).toContain('data-kind="added"');
    expect(html).toContain("Zusammenfassung 2");
  });
  it("Umschaltung nur bei mindestens zwei Varianten; Freigabe bleibt", () => {
    const one = [variant(1, { rank: 1 })];
    expect(wrap(createElement(PlanVariantsPanel, { taskId: "t", planId: "plan-v1", status: "awaiting-approval", decided: false, review: view(one) }))).not.toContain("plan-variants-toggle");
    const two = [variant(1, { rank: 1, chosen: true }), variant(2, { rank: 2 })];
    const html = wrap(createElement(PlanVariantsPanel, { taskId: "t", planId: "plan-v1", status: "awaiting-approval", decided: false, review: view(two) }));
    expect(html).toContain("plan-variants-toggle");
    expect(html).toContain("Nebeneinander");
    expect(html.match(/data-testid="approve-variant"/g)).toHaveLength(1);
  });
});
