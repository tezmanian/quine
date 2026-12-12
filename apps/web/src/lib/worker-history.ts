import type { WorkerMetricPoint } from "./types";

export const HISTORY_WINDOW_MS = 24 * 60 * 60_000;
export const CHART_WIDTH = 240;
export const CHART_HEIGHT = 60;

export interface ChartSeries {
  key: "cpu" | "ram" | "disk";
  /** `points`-Attribut einer SVG-Polylinie; leer, wenn die Reihe keine Werte hat */
  points: string;
  /** Anzahl der Werte der Reihe */
  count: number;
}

const valueOf = (p: WorkerMetricPoint, key: ChartSeries["key"]): number | undefined => {
  if (key === "cpu") return p.cpu;
  if (key === "ram") return p.ramFreePercent;
  const values = Object.values(p.disk ?? {}).filter((v) => Number.isFinite(v));
  return values.length > 0 ? Math.min(...values) : undefined;
};

/**
 * Daten für das Liniendiagramm: je Reihe die Punkte einer SVG-Polylinie. x: Zeit im Fenster der letzten 24 h (links vor 24 h, rechts `now`),
 * y: 0 bis 100 % (oben 100). Punkte außerhalb des Fensters und ungültige Zeiten oder Werte entfallen. Ohne Punkte: leere Reihen.
 */
export function chartSeries(points: readonly WorkerMetricPoint[], now: number, width = CHART_WIDTH, height = CHART_HEIGHT): ChartSeries[] {
  const inWindow = points.filter((p) => {
    const at = Date.parse(p.at);
    return Number.isFinite(at) && at <= now && at >= now - HISTORY_WINDOW_MS;
  });
  return (["cpu", "ram", "disk"] as const).map((key) => {
    const coords: string[] = [];
    for (const p of inWindow) {
      const v = valueOf(p, key);
      if (v === undefined) continue;
      const x = ((Date.parse(p.at) - (now - HISTORY_WINDOW_MS)) / HISTORY_WINDOW_MS) * width;
      const y = height - (Math.min(100, Math.max(0, v)) / 100) * height;
      coords.push(`${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`);
    }
    return { key, points: coords.join(" "), count: coords.length };
  });
}
