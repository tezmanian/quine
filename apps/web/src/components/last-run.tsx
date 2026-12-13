"use client";

import { useEffect, useRef, useState } from "react";
import { LiveLog, useRunLog, type LogRun } from "./live-log";
import { isAtBottom, showJumpToEnd } from "@/lib/log-scroll";
import { describeEvent, formatTime } from "@/lib/merge-history";
import { useIsFallbackUtc, useLocale, useT, useTimeZone } from "@/i18n/provider";

/**
 * „Letzter Lauf“: alle Zeilen des Live-Logs in einer dunklen Box mit eigenem Scrollen. Neue Zeilen scrollen nur dann ans
 * Ende, wenn man schon unten war; sonst erscheint „Zum Ende“. Es wird nur die Box gescrollt, nie die Seite.
 * „Ganzes Log öffnen“ klappt das volle Live-Log auf. Ein gemeinsamer Abruf.
 */
export function LastRun({ taskId, runs, runId }: { taskId: string; runs: LogRun[]; runId?: string }) {
  const t = useT();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const isFallbackUtc = useIsFallbackUtc();
  const log = useRunLog(runs);
  // Gewählter Lauf (`?run=`): nur dessen Zeilen; sonst alle Läufe der Aufgabe.
  const lines = runId ? log.lines.filter((l) => l.runId === runId) : log.lines;
  const box = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true); // Ref statt State: kein Rennen mit dem Effekt
  const [showEnd, setShowEnd] = useState(false);
  const autoTop = useRef<number | null>(null); // Position nach unserem eigenen Scrollen

  // Das Scroll-Ereignis eines programmatischen Scrollens kommt asynchron. Wächst der Inhalt bis dahin, ergäbe die Messung
  // „nicht unten“ und das Mitscrollen wäre dauerhaft aus. Solche Ereignisse werden übergangen.
  const scrollToEnd = (el: HTMLDivElement) => {
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    autoTop.current = el.scrollTop !== before ? el.scrollTop : null;
  };

  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    if (autoTop.current !== null && el.scrollTop === autoTop.current) {
      autoTop.current = null;
      return;
    }
    autoTop.current = null;
    atBottom.current = isAtBottom(el);
    setShowEnd(showJumpToEnd(atBottom.current, lines.length > 0));
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    if (atBottom.current) scrollToEnd(el);
    setShowEnd(showJumpToEnd(atBottom.current, lines.length > 0));
  }, [lines.length]);

  const toEnd = () => {
    const el = box.current;
    if (!el) return;
    scrollToEnd(el);
    atBottom.current = true;
    setShowEnd(false);
  };

  return (
    <div className="space-y-2">
      <div className="relative">
        <div
          ref={box}
          onScroll={onScroll}
          tabIndex={0}
          role="log"
          aria-live="polite"
          aria-label={t("task.lastRun")}
          className="h-80 overflow-y-auto rounded-md p-3 font-mono text-xs text-zinc-100 min-[1100px]:h-[28rem]"
          style={{ background: "#18181B", overscrollBehavior: "contain" }}
          data-testid="last-run"
          data-run={runId}
        >
          {log.loading && <p className="text-zinc-400">{t("ga.lastRun.loading")}</p>}
          {!log.loading && lines.length === 0 && <p className="text-zinc-400">{t("run.noEvents")}</p>}
          <ol className="space-y-1">
            {lines.map((line, i) => {
              const d = describeEvent(line.event, t);
              return (
                <li key={i} className="flex gap-2">
                  <time dateTime={line.at} className="shrink-0 text-zinc-400">
                    {formatTime(line.at, timeZone, locale, isFallbackUtc)}
                  </time>
                  <span className="break-words">
                    {d.kind}: {d.text}
                  </span>
                </li>
              );
            })}
          </ol>
        </div>
        {showEnd && (
          <button type="button" onClick={toEnd} data-testid="log-to-end" className="absolute bottom-3 right-5 rounded-md bg-zinc-100 px-2 py-1 text-xs font-medium text-zinc-900 shadow">
            {t("ga.lastRun.toEnd")}
          </button>
        )}
      </div>
      <details data-testid="full-log" {...(runId ? { open: true } : {})}>
        <summary className="cursor-pointer text-sm underline">{t("ga.lastRun.openFull")}</summary>
        <div className="mt-3">
          <LiveLog taskId={taskId} runs={runs} log={log} {...(runId ? { selectedRunId: runId } : {})} />
        </div>
      </details>
    </div>
  );
}
