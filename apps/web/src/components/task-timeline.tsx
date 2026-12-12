import { getT } from "@/i18n/server";
import { formatTime } from "@/lib/merge-history";
import type { TimelineEntry } from "@/lib/task-timeline";
import type { RunView } from "@/lib/types";
import { agentLabel, overrideBadge } from "@/lib/run-agent";
import { RunDownloads } from "./run-downloads";

/** Zeitleiste: Uhrzeit (Mono), farbiger Punkt, Text; bei Einträgen zu einem Lauf die Download-Links (Log, ggf. Patch). */
export async function TaskTimeline({ entries, taskId, runs = [] }: { entries: TimelineEntry[]; taskId: string; runs?: readonly RunView[] }) {
  const { t, locale, timeZone, isFallbackUtc } = await getT();
  // Anker `#run-<runId>` (Ziel des Stufen-Diagramms): nur am ersten Eintrag je Lauf, damit die ID eindeutig bleibt
  const anchored = new Set<string>();
  return (
    <ol className="space-y-2" data-testid="task-timeline">
      {entries.map((e, i) => {
        const run = e.runId ? runs.find((r) => r.id === e.runId) : undefined;
        const anchor = e.runId && !anchored.has(e.runId) ? `run-${e.runId}` : undefined;
        if (e.runId) anchored.add(e.runId);
        const agent = run ? agentLabel(run, t) : undefined;
        const overridden = run ? overrideBadge(run, t) : undefined;
        return (
          <li key={i} id={anchor} className="flex items-start gap-3 text-sm">
            <time dateTime={e.at} className="shrink-0 whitespace-nowrap font-mono text-xs text-muted-foreground">
              {formatTime(e.at, timeZone, locale, isFallbackUtc)}
            </time>
            <span aria-hidden className="mt-1.5 inline-block size-2 shrink-0 rounded-full" style={{ background: e.color }} />
            <span className="whitespace-pre-wrap break-words">
              {e.text}
              {agent && (
                <span className="text-xs text-muted-foreground" data-testid="timeline-agent">
                  {" "}
                  ({agent})
                </span>
              )}
              {overridden && (
                <span className="text-xs text-muted-foreground" title={overridden.title} data-testid="timeline-override">
                  {" "}
                  [{overridden.label}]
                </span>
              )}
              {e.detail && (
                <span className="block text-xs text-muted-foreground" data-testid="timeline-usage">
                  {e.detail}
                </span>
              )}
              {run && (
                <>
                  {" "}
                  <RunDownloads taskId={taskId} run={run} />
                </>
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
}
