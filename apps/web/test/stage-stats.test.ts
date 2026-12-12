// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createT } from "@/i18n/translate";
import { getCatalog, referenceCatalog } from "@/i18n/messages";
import { formatDuration, formatPercent, stageRows } from "@/lib/stage-stats";
import type { StageStatsView, StageStatView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let results: Record<number, StageStatsView | "error">;
vi.mock("@/i18n/server", () => ({ getT: async () => ({ locale: "de", t: createT("de", getCatalog("de"), referenceCatalog) }) }));
vi.mock("@/lib/api", () => ({
  getProjectStageStats: async (_id: string, days: number) => {
    const r = results[days];
    if (r === "error" || r === undefined) throw new Error("x");
    return r;
  },
}));
const { ProjectStageStats } = await import("@/components/project-stage-stats");

const STAGES = ["plan", "plan-review", "build", "ci-fix", "conflict-fix", "review", "learner"];
const stat = (stage: string, over: Partial<StageStatView> = {}): StageStatView => ({
  stage,
  count: 0,
  succeeded: 0,
  failed: 0,
  successRate: null,
  medianMs: null,
  p90Ms: null,
  costUsd: null,
  incomplete: false,
  flags: { lowSuccess: false, slow: false },
  ...over,
});
const view = (days: number, over: Record<string, Partial<StageStatView>> = {}): StageStatsView => ({ projectId: "p", days, stages: STAGES.map((s) => stat(s, over[s])) });

describe("Formatierung", () => {
  it("Dauer", () => {
    expect(formatDuration(null)).toBeUndefined();
    expect(formatDuration(850)).toBe("850 ms");
    expect(formatDuration(12_400)).toBe("12 s");
    expect(formatDuration(200_000)).toBe("3 min 20 s");
    expect(formatDuration(3_900_000)).toBe("1 h 05 min");
  });
  it("Prozent", () => {
    expect(formatPercent(null, "de")).toBeUndefined();
    expect(formatPercent(2 / 3, "en")).toBe("67%");
    expect(formatPercent(1, "de")).toMatch(/^100\s?%$/);
  });
  it("Zeilen: Kosten nur mit Angabe, unvollständig nur bei Läufen", () => {
    const rows = stageRows([stat("plan"), stat("build", { count: 2, successRate: 0.5, medianMs: 1000, p90Ms: 2000, costUsd: 1.5, incomplete: true, flags: { lowSuccess: true, slow: false } })], "en");
    expect(rows[0]).toMatchObject({ stage: "plan", cost: undefined, successRate: undefined, flagged: false, incomplete: false });
    expect(rows[1]).toMatchObject({ successRate: "50%", median: "1 s", p90: "2 s", cost: "$1.50", incomplete: true, flagged: true });
  });
});

describe("ProjectStageStats", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const render = async (): Promise<void> => {
    const el = await ProjectStageStats({ projectId: "p" });
    act(() => root.render(el));
  };
  const q = (id: string) => host.querySelector(`[data-testid="${id}"]`);

  it("markiert Ausreißer mit Text, nicht nur mit Farbe", async () => {
    results = { 7: view(7, { build: { count: 6, successRate: 0.5, medianMs: 1000, p90Ms: 5000, flags: { lowSuccess: true, slow: true } }, plan: { count: 2, successRate: 1, medianMs: 1000, p90Ms: 1000 } }), 30: view(30) };
    await render();
    expect(q("stage-stats-flag-low-7-build")?.textContent).toContain("niedrige Erfolgsquote");
    expect(q("stage-stats-flag-slow-7-build")?.textContent).toContain("lange Dauer");
    expect(q("stage-stats-row-7-build")?.getAttribute("data-flagged")).toBe("true");
    expect(q("stage-stats-row-7-plan")?.getAttribute("data-flagged")).toBeNull();
    expect(q("stage-stats-flag-low-7-plan")).toBeNull();
    expect(q("stage-stats-row-7-build")?.textContent).toContain("50");
    expect(q("stage-stats-empty-30")).not.toBeNull();
  });

  it("Fehlerzustand je Fenster", async () => {
    results = { 7: "error", 30: view(30, { review: { count: 1, successRate: 1, costUsd: 0.2, incomplete: true } }) };
    await render();
    expect(q("stage-stats-error-7")).not.toBeNull();
    expect(q("stage-stats-row-30-review")?.textContent).toContain("unvollständig");
    expect(q("stage-stats-row-30-plan")?.textContent).toContain("–");
  });
});
