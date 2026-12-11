import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createFormat } from "@/i18n/format";
import type { LearningOverview } from "@/lib/types";

vi.mock("@/i18n/server", async () => {
  const { tDe: t } = await import("./helpers/i18n");
  return { getT: async () => ({ t, format: createFormat("de", "UTC") }) };
});

const { LearningImpactCard } = await import("@/components/learning-impact");
const html = async (overview: LearningOverview | undefined): Promise<string> => renderToStaticMarkup((await LearningImpactCard({ overview })) as never);

const rule = (over: Partial<LearningOverview["rules"][number]> = {}): LearningOverview["rules"][number] => ({ id: "tests-ergaenzen", since: "2026-09-01", ageDays: 10, roles: ["implementer"], evidence: 2, hits: { before: 3, after: 0 }, removeSuggested: false, ...over });
const overview = (rules: LearningOverview["rules"], over: Partial<LearningOverview> = {}): LearningOverview => ({ projectId: "p", mode: "suggest", rules, removeAfterDays: 90, ...over });

describe("Wirkung der Regeln (Karte)", () => {
  it("Leerzustand mit Hinweis", async () => {
    const out = await html(overview([]));
    expect(out).toContain("learning-impact-empty");
    expect(out).toContain("Noch keine Regeln gemessen");
    expect(out).not.toContain("learning-impact-table");
  });

  it("Zeilen: Regel, Seit, Treffer davor und danach, Hinweis", async () => {
    const out = await html(
      overview([
        rule(),
        rule({ id: "alt", ageDays: 120, hits: { before: 2, after: 0 } }),
        rule({ id: "vorgeschlagen", ageDays: 120, removeSuggested: true }),
        rule({ id: "aktiv", hits: { before: 2, after: 4, lastAt: "2026-12-05T10:00:00Z" } }),
      ]),
    );
    expect(out.match(/data-testid="learning-impact-row"/g)).toHaveLength(4);
    expect(out).toContain("Treffer davor");
    expect(out).toContain("Treffer danach");
    expect(out).toContain("Noch keine Treffer danach");
    expect(out).toContain("Ohne Wirkung seit 120 Tagen");
    expect(out).toContain("Entfernen vorgeschlagen");
    expect(out).toContain("Noch Treffer, zuletzt am");
    expect(out).toMatch(/>4<\/td>/);
  });

  it("zeigt den offenen Pull Request als Link", async () => {
    const out = await html(overview([rule()], { pullRequest: { number: 7, url: "https://git.example/acme/app/pull/7" } }));
    expect(out).toContain('href="https://git.example/acme/app/pull/7"');
    expect(out).toContain("#7");
  });

  it("ohne Daten oder bei learning.mode off: keine Karte; Kennung wird als Text ausgegeben", async () => {
    expect(await html(undefined)).toBe("");
    expect(await html(overview([rule()], { mode: "off" }))).toBe("");
    expect(await html(overview([rule({ id: "<img src=x>" })]))).not.toContain("<img");
  });
});
