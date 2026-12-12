import { getT } from "@/i18n/server";
import { formatDuration } from "@/lib/agent-session";
import { agentLabel } from "@/lib/run-agent";
import { phaseLabel } from "@/lib/status";
import type { StageTimeline, TimeSegment } from "@/lib/task-durations";

const WORK = "#1F6FEB";
/** Wartezeiten: helle Variante, je Grund eine Tönung; die Farbe allein trägt nie die Information (Legende, title, aria-label). */
const WAIT: Record<string, string> = { worker: "#C9D1DC", human: "#F6D98B", dependency: "#D9C7F2", uptime: "#F4B8BE" };

function segStyle(s: TimeSegment): React.CSSProperties {
  if (s.kind === "work") return { background: WORK };
  if (s.kind === "setup") return { background: `repeating-linear-gradient(45deg, ${WORK}99, ${WORK}99 4px, #FFFFFF 4px, #FFFFFF 8px)` };
  return { background: WAIT[s.reason ?? "worker"] };
}

/** Zeit je Stufe: ein Balken je Lauf auf gemeinsamer Zeitachse, Wartezeiten heller als Arbeit, darunter die Summen. Ohne Läufe keine Ausgabe. */
export async function TaskDurations({ timeline }: { timeline: StageTimeline }) {
  const { t, locale } = await getT();
  if (timeline.rows.length === 0 || timeline.from === undefined || timeline.spanMs <= 0) return null;
  const origin = Date.parse(timeline.from);
  const fmt = (v: number): string => formatDuration(v, locale) || "0 s";
  const label = (s: TimeSegment): string => {
    const name = s.kind === "work" ? t("taskDurations.work") : s.kind === "setup" ? t("taskDurations.setup") : t(`taskDurations.wait.${s.reason ?? "worker"}`);
    return `${name}: ${fmt(s.ms)}`;
  };
  return (
    <section className="space-y-3" aria-label={t("taskDurations.title")} data-testid="task-durations">
      <h2 className="text-lg font-semibold">{t("taskDurations.title")}</h2>
      <p className="text-sm" data-testid="task-durations-totals">
        <span>{t("taskDurations.waitingForYou")}: {fmt(timeline.waitingForYouMs)}</span> · <span>{t("taskDurations.agentWorking")}: {fmt(timeline.agentWorkingMs)}</span>
        {timeline.setupMs > 0 && <> · <span>{t("taskDurations.setupTotal")}: {fmt(timeline.setupMs)}</span></>}
        {timeline.otherWaitMs > 0 && <> · <span>{t("taskDurations.otherWait")}: {fmt(timeline.otherWaitMs)}</span></>}
      </p>
      <p className="text-xs text-muted-foreground">{t("taskDurations.hint")}</p>
      <ol className="space-y-2">
        {timeline.rows.map((row, i) => {
          const name = row.phase ? phaseLabel(row.phase, t) : t("taskDurations.open");
          const agent = row.agent;
          return (
            <li key={row.runId ?? `open-${i}`} className="space-y-0.5" data-testid="task-durations-row">
              <div className="text-xs text-muted-foreground">
                {name}
                {agent ? ` · ${agent}` : ""}
              </div>
              <div className="relative h-4 w-full rounded bg-muted">
                {row.segments.map((s, j) => {
                  const left = ((Date.parse(s.from) - origin) / timeline.spanMs) * 100;
                  const width = Math.max((s.ms / timeline.spanMs) * 100, 0.5);
                  return (
                    <span
                      key={j}
                      className="absolute top-0 h-full"
                      role="img"
                      aria-label={label(s)}
                      title={label(s)}
                      data-kind={s.kind}
                      {...(s.reason ? { "data-reason": s.reason } : {})}
                      style={{ left: `${left}%`, width: `${width}%`, ...segStyle(s) }}
                    />
                  );
                })}
              </div>
              <div className="text-xs">{row.segments.map(label).join(" · ")}</div>
            </li>
          );
        })}
      </ol>
      <ul className="flex flex-wrap gap-x-3 gap-y-1 text-xs" data-testid="task-durations-legend">
        {(["work", "setup"] as const).map((k) => (
          <li key={k} className="flex items-center gap-1">
            <span aria-hidden className="inline-block h-3 w-3 rounded-sm border" style={segStyle({ kind: k, from: "", to: "", ms: 0 })} />
            {t(`taskDurations.${k}`)}
          </li>
        ))}
        {(["worker", "human", "dependency", "uptime"] as const).map((r) => (
          <li key={r} className="flex items-center gap-1">
            <span aria-hidden className="inline-block h-3 w-3 rounded-sm border" style={{ background: WAIT[r] }} />
            {t(`taskDurations.wait.${r}`)}
          </li>
        ))}
      </ul>
    </section>
  );
}
