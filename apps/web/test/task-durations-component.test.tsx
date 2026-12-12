import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getCatalog } from "@/i18n/messages";
import { createT } from "@/i18n/translate";
import { referenceCatalog } from "@/i18n/messages";
import { createFormat } from "@/i18n/format";
import { buildStageTimeline } from "@/lib/task-durations";

vi.mock("@/i18n/server", () => ({ getT: async () => ({ t: createT("de", getCatalog("de"), referenceCatalog), format: createFormat("de", "UTC"), locale: "de" }) }));

import { TaskDurations } from "@/components/task-durations";

const T = (m: number): string => new Date(Date.UTC(2026, 11, 1, 10, m)).toISOString();
const render = async (timeline: ReturnType<typeof buildStageTimeline>) => renderToStaticMarkup(await TaskDurations({ timeline }));

describe("TaskDurations", () => {
  it("rendert Balken, Legende und Summen", async () => {
    const timeline = buildStageTimeline({ task: { createdAt: T(0), status: "done" }, runs: [{ id: "a", phase: "build", agent: "x", status: "succeeded", startedAt: T(2), finishedAt: T(10) } as never], setups: [{ runId: "a", from: T(2), to: T(3) }] });
    const html = await render(timeline);
    expect(html).toContain("Wartet auf dich");
    expect(html).toContain("Agent arbeitet");
    expect(html).toContain('data-kind="work"');
    expect(html).toContain('data-kind="setup"');
    expect(html).toContain('data-reason="worker"');
    expect(html).toContain("task-durations-legend");
  });
  it("keine Ausgabe ohne Läufe", async () => {
    expect(await render(buildStageTimeline({ task: { createdAt: T(0), status: "new" }, runs: [] }))).toBe("");
  });
});
