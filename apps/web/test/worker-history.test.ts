import { describe, expect, it } from "vitest";
import { chartSeries, CHART_HEIGHT, CHART_WIDTH, HISTORY_WINDOW_MS } from "@/lib/worker-history";
import type { WorkerMetricPoint } from "@/lib/types";

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const at = (msAgo: number): string => new Date(NOW - msAgo).toISOString();

describe("chartSeries", () => {
  it("ohne Punkte: leere Reihen", () => {
    expect(chartSeries([], NOW).map((s) => s.count)).toEqual([0, 0, 0]);
    expect(chartSeries([], NOW).map((s) => s.points)).toEqual(["", "", ""]);
  });

  it("Punkte: x nach Zeit (links vor 24 h, rechts jetzt), y nach Prozent (oben 100)", () => {
    const points: WorkerMetricPoint[] = [
      { at: at(HISTORY_WINDOW_MS), cpu: 0, ramFreePercent: 100, disk: { docker: 50 } },
      { at: at(0), cpu: 100, ramFreePercent: 50, disk: { docker: 20, data: 80 } },
    ];
    const [cpu, ram, disk] = chartSeries(points, NOW);
    expect(cpu).toEqual({ key: "cpu", count: 2, points: `0,${CHART_HEIGHT} ${CHART_WIDTH},0` });
    expect(ram?.points).toBe(`0,0 ${CHART_WIDTH},${CHART_HEIGHT / 2}`);
    expect(disk?.points).toBe(`0,${CHART_HEIGHT / 2} ${CHART_WIDTH},${CHART_HEIGHT * 0.8}`); // kleinster Ort je Punkt
  });

  it("verwirft Punkte außerhalb des Fensters, in der Zukunft und mit ungültiger Zeit; fehlende Werte lassen die Reihe aus", () => {
    const points: WorkerMetricPoint[] = [
      { at: at(HISTORY_WINDOW_MS + 60_000), cpu: 10 },
      { at: at(-60_000), cpu: 20 },
      { at: "kaputt", cpu: 30 },
      { at: at(1000), containers: 2 },
      { at: at(2000), cpu: 40 },
    ];
    const [cpu, ram, disk] = chartSeries(points, NOW);
    expect(cpu?.count).toBe(1);
    expect(ram?.count).toBe(0);
    expect(disk?.count).toBe(0);
  });

  it("begrenzt Werte auf 0 bis 100", () => {
    const [cpu] = chartSeries([{ at: at(0), cpu: 150 }], NOW);
    expect(cpu?.points).toBe(`${CHART_WIDTH},0`);
  });
});
