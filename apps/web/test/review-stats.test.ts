import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createFormat } from "@/i18n/format";
import type { ReviewStatsOverview } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";

let current = tDe;
vi.mock("@/i18n/server", () => ({ getT: async () => ({ t: current, format: createFormat("de", "UTC") }) }));

const { ReviewStatsCard } = await import("@/components/review-stats");
const html = async (stats: ReviewStatsOverview | undefined): Promise<string> => renderToStaticMarkup((await ReviewStatsCard({ stats })) as never);
const week = (over: Partial<ReviewStatsOverview["weeks"][number]> = {}): ReviewStatsOverview["weeks"][number] => ({ week: "2026-W50", reviews: 0, findings: { important: 0, minor: 0 }, adopted: 0, ignored: 0, missed: 0, ...over });
const stats = (over: Partial<ReviewStatsOverview> = {}): ReviewStatsOverview => ({ projectId: "p", weeks: [week()], agents: [], ...over });

describe("Trefferquote der Reviews (Karte)", () => {
  it("ohne Daten: keine Karte; leer: Hinweis ohne Tabellen", async () => {
    current = tDe;
    expect(await html(undefined)).toBe("");
    const out = await html(stats());
    expect(out).toContain("review-stats-empty");
    expect(out).toContain("Noch keine Reviews gemessen");
    expect(out).not.toContain("review-stats-weeks");
  });

  it("Tabellen je Woche und je Agent, Quote als Text, ohne Nenner ein Strich", async () => {
    current = tDe;
    const out = await html(
      stats({
        weeks: [week({ week: "2026-W49" }), week({ reviews: 4, findings: { important: 3, minor: 2 }, adopted: 2, ignored: 1, missed: 1 })],
        agents: [
          { agentId: "reviewer", name: "Reviewer <b>", reviews: 4, findings: { important: 3, minor: 2 }, adopted: 2, missed: 1, hitRate: 0.5 },
          { agentId: "x", name: "x", reviews: 1, findings: { important: 1, minor: 0 }, adopted: 1, missed: 0 },
        ],
      }),
    );
    expect(out.match(/data-testid="review-stats-week"/g)).toHaveLength(2);
    expect(out.match(/data-testid="review-stats-agent"/g)).toHaveLength(2);
    expect(out).toContain("50 %");
    expect(out).toContain("keine Reviews ohne wichtige Befunde");
    expect(out).toContain("Übersehen");
    expect(out).toContain("Reviewer &lt;b&gt;");
    expect(out).toContain("Näherung");
  });

  it("englische Texte", async () => {
    current = tEn;
    const out = await html(stats({ weeks: [week({ reviews: 1 })], agents: [{ agentId: "r", name: "R", reviews: 1, findings: { important: 0, minor: 0 }, adopted: 0, missed: 0, hitRate: 1 }] }));
    expect(out).toContain("Review hit rate");
    expect(out).toContain("Missed");
    expect(out).toContain("100 %");
  });
});
