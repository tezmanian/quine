import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import { canChooseVariant, entriesOfVariant, hasVariants, rankedVariants } from "@/lib/plan-review";
import { waitReasonText } from "@/lib/wait-reason";
import type { PlanReviewEntry, PlanReviewView, PlanVariant } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";

const approvePlan = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ approvePlan: (...args: unknown[]) => approvePlan(...args) }));

const { taskControlAction } = await import("@/app/actions");
const { PlanVariantsPanel } = await import("@/components/plan-variants-panel");

const variant = (n: number, over: Partial<PlanVariant> = {}): PlanVariant => ({
  planId: `plan-v${n}`,
  variant: n,
  number: n,
  agent: `planner-${n}`,
  name: `Planer ${n}`,
  focus: n === 1 ? "Sicherheit" : "",
  plan: { summary: `Zusammenfassung ${n}`, steps: ["Schritt"], files: ["src/a.ts"], tests: ["t"], risks: ["r"] },
  chosen: false,
  ...over,
});
const entry = (over: Partial<PlanReviewEntry>): PlanReviewEntry => ({ round: 1, variant: 1, critic: 1, findings: [], requiresHuman: false, at: "2026-12-10T10:00:00Z", ...over });
const view = (over: Partial<PlanReviewView> = {}): PlanReviewView => ({
  planId: "plan-v2",
  status: "done",
  round: 1,
  maxRounds: 1,
  critics: 1,
  threshold: 85,
  humanReasons: [],
  reviews: [entry({ variant: 1, score: 70 }), entry({ variant: 2, score: 92, findings: [{ severity: "minor", file: "src/b.ts", line: 4, reason: "<img src=x onerror=alert(1)>" }] })],
  variants: [variant(1, { rank: 2, score: 70, passed: false }), variant(2, { rank: 1, score: 92, passed: true, chosen: true })],
  ...over,
});

const render = (locale: "de" | "en", user: CurrentUser, v: PlanReviewView, status = "awaiting-approval", decided = false): string =>
  renderToStaticMarkup(
    createElement(I18nProvider, {
      locale,
      catalog: catalogWithFallback(locale),
      children: createElement(CurrentUserProvider, { user, children: createElement(PlanVariantsPanel, { taskId: "t1", planId: "plan-v2", status, decided, review: v }) as ReactElement }),
    }),
  );
const can: CurrentUser = { actions: { decidePlan: true } };
const cannot: CurrentUser = { actions: { decidePlan: false } };
const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => approvePlan.mockReset());

describe("Varianten: Hilfen", () => {
  it("Rangfolge, Bewertungen je Variante, Freigabe nur bei unentschiedenem Plan", () => {
    const v = view({ variants: [variant(1), variant(2, { rank: 1 }), variant(3, { rank: 2 })] });
    expect(rankedVariants(v).map((x) => x.number)).toEqual([2, 3, 1]); // ohne Rang zuletzt
    expect(entriesOfVariant(v, 2).map((e) => e.score)).toEqual([92]);
    expect(entriesOfVariant(v, 9)).toEqual([]);
    expect(hasVariants(v)).toBe(true);
    expect(hasVariants(view({ variants: [] }))).toBe(false);
    expect(hasVariants(undefined)).toBe(false);
    expect(canChooseVariant("awaiting-approval", false)).toBe(true);
    expect(canChooseVariant("awaiting-approval", true)).toBe(false);
    expect(canChooseVariant("queued", false)).toBe(false);
  });
});

describe("Varianten: Anzeige", () => {
  it("Rang, Planer, Punkte, Kurzfassung, Befunde; Fremdtext bleibt Text", () => {
    const html = render("de", can, view());
    expect(html).toContain("Varianten der Planer");
    expect(html).toContain("Platz 1");
    expect(html).toContain("Platz 2");
    expect(html).toContain("Planer: Planer 1 (Sicherheit)");
    expect(html).toContain("Ø 92 Punkte");
    expect(html).toContain("von allen Prüfern bestanden");
    expect(html).toContain("zur Freigabe");
    expect(html).toContain("Zusammenfassung 1");
    expect(html).toContain("Planinhalt anzeigen");
    expect(html).toContain("src/b.ts:4:");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;img");
    expect(html.indexOf("Variante 2")).toBeLessThan(html.indexOf("Variante 1"));
  });

  it("englische Texte; ohne Prüfer „nicht bewertet“", () => {
    const html = render("en", can, view({ critics: 0, reviews: [], variants: [variant(1, { rank: 1, chosen: true }), variant(2, { rank: 2 })] }));
    expect(html).toContain("Planner variants");
    expect(html).toContain("not rated");
    expect(html).toContain("Approve this variant");
  });

  it("Schaltfläche „Diese Variante freigeben“ nur bei Berechtigung, unentschiedenem Plan und für die nicht gewählte Variante", () => {
    const html = render("de", can, view());
    expect(html.match(/data-testid="approve-variant"/g)).toHaveLength(1);
    expect(html).toContain('name="variantId" value="plan-v1"');
    expect(html).toContain('name="planId" value="plan-v2"');
    expect(html).toContain("Diese Variante freigeben");
    expect(render("de", cannot, view())).not.toContain("approve-variant");
    expect(render("de", can, view(), "queued", true)).not.toContain("approve-variant");
    expect(render("de", can, view(), "awaiting-approval", true)).not.toContain("approve-variant");
  });

  it("laufende Bewertung zeigt den Status", () => {
    expect(render("de", can, view({ status: "reviewing" }))).toContain("Die Varianten werden bewertet");
  });
});

describe("Varianten: Freigabe und Wartegrund", () => {
  it("die Aktion „approve“ schickt variantId an den Server", async () => {
    approvePlan.mockResolvedValue({});
    const r = await taskControlAction(undefined, form({ action: "approve", taskId: "t1", planId: "plan-v2", variantId: "plan-v1" }));
    expect(r.ok).toBe(true);
    expect(approvePlan).toHaveBeenCalledWith("plan-v2", { variantId: "plan-v1" });
  });

  it("ohne variantId bleibt die Freigabe wie bisher", async () => {
    approvePlan.mockResolvedValue({});
    await taskControlAction(undefined, form({ action: "approve", taskId: "t1", planId: "plan-v2", comment: "ok" }));
    expect(approvePlan).toHaveBeenCalledWith("plan-v2", { comment: "ok" });
  });

  it("Wartegründe in beiden Sprachen", () => {
    const de = { t: tDe, format: { dateTime: String } } as never;
    const en = { t: tEn, format: { dateTime: String } } as never;
    expect(waitReasonText(de, { code: "planner-variants", params: { number: 2, of: 3 } })).toBe("Planer 2 von 3 plant.");
    expect(waitReasonText(en, { code: "planner-variants", params: { number: 2, of: 3 } })).toBe("Planner 2 of 3 is planning.");
    expect(waitReasonText(de, { code: "variants-review", params: {} })).toBe("Die Varianten der Planer werden bewertet.");
    expect(waitReasonText(en, { code: "variants-review", params: {} })).toBe("The planner variants are being rated.");
  });
});
