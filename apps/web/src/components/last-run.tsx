"use client";

import { LiveLog, useRunLog, type LogRun } from "./live-log";
import { describeEvent, formatTime } from "@/lib/merge-history";

const TAIL = 8;

/** „Letzter Lauf“: die letzten Zeilen des Live-Logs im dunklen Feld; „Ganzes Log öffnen“ klappt das volle Live-Log auf. Ein gemeinsamer Abruf. */
export function LastRun({ runs }: { runs: LogRun[] }) {
  const log = useRunLog(runs);
  const tail = log.lines.slice(-TAIL);
  return (
    <div className="space-y-2">
      <div className="rounded-md p-3 font-mono text-xs text-zinc-100" style={{ background: "#18181B" }} data-testid="last-run">
        {log.loading && <p className="text-zinc-400">Verlauf wird geladen …</p>}
        {!log.loading && tail.length === 0 && <p className="text-zinc-400">Noch keine Ereignisse.</p>}
        <ol className="space-y-1">
          {tail.map((line, i) => {
            const d = describeEvent(line.event);
            return (
              <li key={i} className="flex gap-2">
                <time dateTime={line.at} className="shrink-0 text-zinc-400">
                  {formatTime(line.at)}
                </time>
                <span className="break-words">
                  {d.kind}: {d.text}
                </span>
              </li>
            );
          })}
        </ol>
      </div>
      {(
        <details data-testid="full-log">
          <summary className="cursor-pointer text-sm underline">Ganzes Log öffnen</summary>
          <div className="mt-3">
            <LiveLog runs={runs} log={log} />
          </div>
        </details>
      )}
    </div>
  );
}
