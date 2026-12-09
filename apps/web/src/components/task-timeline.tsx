import { getT } from "@/i18n/server";
import { formatTime } from "@/lib/merge-history";
import type { TimelineEntry } from "@/lib/task-timeline";

/** Zeitleiste: Uhrzeit (Mono), farbiger Punkt, Text. */
export async function TaskTimeline({ entries }: { entries: TimelineEntry[] }) {
  const { locale } = await getT();
  return (
    <ol className="space-y-2" data-testid="task-timeline">
      {entries.map((e, i) => (
        <li key={i} className="flex items-start gap-3 text-sm">
          <time dateTime={e.at} className="w-16 shrink-0 font-mono text-xs text-muted-foreground">
            {formatTime(e.at, undefined, locale)}
          </time>
          <span aria-hidden className="mt-1.5 inline-block size-2 shrink-0 rounded-full" style={{ background: e.color }} />
          <span className="whitespace-pre-wrap break-words">{e.text}</span>
        </li>
      ))}
    </ol>
  );
}
