import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { TaskStageGraph } from "@/components/task-stage-graph";
import { buildStageGraph } from "@/lib/task-stages";
import { tDe } from "./helpers/i18n";

describe("TaskStageGraph", () => {
  const stages = buildStageGraph({ taskId: "t1", status: "running", sourceKind: "tracker", runs: [{ id: "r1", taskId: "t1", phase: "build", agent: "a", status: "running", startedAt: "2026-12-11T10:00:00Z" }], plans: [] }, tDe);
  const html = renderToStaticMarkup(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), timeZone: "UTC", children: createElement(TaskStageGraph, { stages }) }));

  it("ist eine Liste mit Statustext je Stufe", () => {
    expect(html).toContain('<ol');
    expect(html.match(/<li /g)).toHaveLength(9);
    expect(html).toContain("Läuft");
    expect(html).toContain("Übersprungen");
    expect(html).toContain("Offen");
  });

  it("markiert die aktuelle Stufe mit aria-current und verlinkt den Lauf", () => {
    expect(html.match(/aria-current="step"/g)).toHaveLength(1);
    expect(html).toMatch(/aria-current="step"[^>]*data-stage="build"/);
    expect(html).toContain('href="/tasks/t1#run-r1"');
  });
});
