import { chartSeries, CHART_HEIGHT, CHART_WIDTH } from "@/lib/worker-history";
import type { WorkerMetricPoint } from "@/lib/types";

const STROKE: Record<string, string> = { cpu: "#2563eb", ram: "#16a34a", disk: "#d97706" };

/**
 * Verlauf der letzten 24 Stunden als kleines SVG-Liniendiagramm (ohne Bibliothek): CPU belegt, RAM frei und freie Platte in Prozent.
 * Die Daten sind schon auf 24 h gekappt; `now` kommt vom Aufrufer (Server-Komponente), damit die Ausgabe reproduzierbar ist.
 */
export function WorkerHistory({ workerId, points, now, labels }: { workerId: string; points: WorkerMetricPoint[]; now: number; labels: { title: string; empty: string; cpu: string; ram: string; disk: string; axis: string; label: string } }) {
  const series = chartSeries(points, now);
  const any = series.some((s) => s.count > 0);
  return (
    <div className="space-y-1" data-testid={`worker-history-${workerId}`}>
      <p className="text-xs font-medium">{labels.title}</p>
      {!any ? (
        <p className="text-xs text-muted-foreground" data-testid="worker-history-empty">
          {labels.empty}
        </p>
      ) : (
        <>
          <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} width={CHART_WIDTH} height={CHART_HEIGHT} role="img" aria-label={labels.label} className="rounded border bg-white" data-testid="worker-history-chart">
            {[0, 50, 100].map((p) => (
              <line key={p} x1={0} x2={CHART_WIDTH} y1={CHART_HEIGHT - (p / 100) * CHART_HEIGHT} y2={CHART_HEIGHT - (p / 100) * CHART_HEIGHT} stroke="#e5e7eb" strokeWidth={0.5} />
            ))}
            {series
              .filter((s) => s.count > 0)
              .map((s) =>
                s.count === 1 ? (
                  <circle key={s.key} cx={s.points.split(",")[0]} cy={s.points.split(",")[1]} r={1.5} fill={STROKE[s.key]} data-series={s.key} />
                ) : (
                  <polyline key={s.key} points={s.points} fill="none" stroke={STROKE[s.key]} strokeWidth={1.2} data-series={s.key} />
                ),
              )}
          </svg>
          <ul className="flex flex-wrap gap-x-3 text-xs text-muted-foreground">
            {series
              .filter((s) => s.count > 0)
              .map((s) => (
                <li key={s.key}>
                  <span style={{ color: STROKE[s.key] }}>●</span> {labels[s.key]}
                </li>
              ))}
          </ul>
          <p className="text-xs text-muted-foreground">{labels.axis}</p>
        </>
      )}
    </div>
  );
}
