"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { parseCiHeldLine, summarizeCiHeld } from "@/lib/ci-held";
import { groupChecksByAttempt, parseChecksLine, type ChecksState } from "@/lib/checks-log";
import { summarizeFileChanges } from "@/lib/file-changes";
import { describeEvent, formatTime, mergeHistory, sortLines, type LogLine } from "@/lib/merge-history";
import { useFormat, useIsFallbackUtc, useLocale, useT, useTimeZone } from "@/i18n/provider";
import { agentLabel, overrideBadge, type RunOverrideInfo } from "@/lib/run-agent";
import { phaseLabel, runStatusLabel } from "@/lib/status";
import type { HistoryEntry, RunHistory, RunView } from "@/lib/types";
import { RunDownloads } from "./run-downloads";
import { SessionView } from "./session-view";
import { useEvents, useQuineEvents } from "./events-provider";

const CHECKS_STYLE: Record<ChecksState, string> = {
  green: "text-green-800 font-medium",
  red: "text-red-800 font-medium",
  info: "text-muted-foreground",
};

export interface LogRun {
  id: string;
  phase: string;
  status: string;
  patch?: RunView["patch"];
  patchDeleted?: boolean | undefined;
  artifacts?: RunView["artifacts"];
  artifactsDeleted?: boolean | undefined;
  model?: string | undefined;
  /** Tatsächlich genutzte Modelle (aus der Nutzung des Laufs) */
  models?: string[] | undefined;
  agentId?: string | undefined;
  effort?: string | undefined;
  override?: RunOverrideInfo | undefined;
}

async function loadHistory(runId: string): Promise<{ lines: LogLine[]; truncated: boolean; deleted: boolean }> {
  const res = await fetch(`/api/runs/${encodeURIComponent(runId)}/events`, { cache: "no-store" });
  if (!res.ok) return { lines: [], truncated: false, deleted: false };
  const history = (await res.json()) as RunHistory;
  return { lines: history.events.map((e) => ({ runId, at: e.at, seq: e.seq, event: e.event })), truncated: history.truncated, deleted: history.deleted === true };
}

export interface RunLogState {
  lines: LogLine[];
  truncated: string[];
  /** Läufe, deren Verlauf die Aufbewahrung gelöscht hat */
  deleted?: string[];
  loading: boolean;
}

/**
 * Verlauf der Läufe einer Aufgabe: zuerst vom Server (auch nach Neuladen oder Neustart), dann neue Ereignisse über den
 * WebSocket. Ein Aufruf je Seite; „Letzter Lauf“ und das volle Live-Log teilen sich das Ergebnis.
 */
export function useRunLog(runs: LogRun[]): RunLogState {
  const { generation } = useEvents();
  const runKey = runs.map((r) => r.id).join(",");
  const ids = useMemo(() => new Set(runKey === "" ? [] : runKey.split(",")), [runKey]);
  const [lines, setLines] = useState<LogLine[]>([]);
  const [truncated, setTruncated] = useState<string[]>([]);
  const [deleted, setDeleted] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const buffer = useRef<LogLine[] | undefined>(undefined);

  useQuineEvents((event) => {
    if (event.type !== "run.event" || !ids.has(event.runId)) return;
    const line: LogLine = { runId: event.runId, at: event.at ?? new Date().toISOString(), seq: event.seq, event: event.event };
    if (buffer.current) buffer.current.push(line);
    else setLines((list) => (line.seq !== undefined && list.some((l) => l.runId === line.runId && l.seq === line.seq) ? list : sortLines([...list, line])));
  });

  useEffect(() => {
    let cancelled = false;
    buffer.current = []; // während des Ladens eintreffende Ereignisse sammeln
    setLoading(true);
    void (async () => {
      const loaded = await Promise.all([...ids].map((id) => loadHistory(id)));
      if (cancelled) return;
      const history = loaded.flatMap((l) => l.lines);
      setTruncated([...ids].filter((_, i) => loaded[i]?.truncated));
      setDeleted([...ids].filter((_, i) => loaded[i]?.deleted));
      setLines(mergeHistory(history, buffer.current ?? []));
      buffer.current = undefined;
      setLoading(false);
    })();
    return () => {
      cancelled = true;
      buffer.current = undefined;
    };
  }, [ids, generation]);

  return { lines, truncated, deleted, loading };
}

/** Live-Log der Läufe einer Aufgabe; darüber je Lauf die geänderten Dateien, jede nur einmal (Entscheidung 0010, Punkt 6). */
export function LiveLog({ taskId, runs, log, selectedRunId }: { taskId: string; runs: LogRun[]; log: RunLogState; selectedRunId?: string }) {
  const t = useT();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const isFallbackUtc = useIsFallbackUtc();
  const format = useFormat();
  const { lines, truncated, deleted = [], loading } = log;
  const [raw, setRaw] = useState(false);
  const byRun = (runId: string): HistoryEntry[] => lines.filter((l) => l.runId === runId).map((l, i) => ({ at: l.at, seq: l.seq ?? i + 1, event: l.event }));

  return (
    <div className="space-y-4">
      {runs.map((run) => {
        const files = summarizeFileChanges(byRun(run.id));
        const attempts = groupChecksByAttempt(byRun(run.id));
        const ciHeld = summarizeCiHeld(byRun(run.id));
        const agent = agentLabel(run, t);
        const overridden = overrideBadge(run, t);
        return (
          <div key={run.id} data-testid={`run-${run.phase}`} data-selected={run.id === selectedRunId ? "true" : undefined} className={`space-y-1 ${run.id === selectedRunId ? "rounded-md ring-2 ring-blue-500 ring-offset-2" : ""}`}>
            <h3 className="text-sm font-medium">
              {phaseLabel(run.phase, t)}{" "}
              <Badge variant="outline">{runStatusLabel(run.status, t)}</Badge>{" "}
              {agent && (
                <>
                  <Badge variant="secondary" data-testid={`run-agent-${run.phase}`}>
                    {agent}
                  </Badge>{" "}
                </>
              )}
              {overridden && (
                <>
                  <Badge variant="outline" title={overridden.title} data-testid={`run-override-${run.phase}`}>
                    {overridden.label}
                  </Badge>{" "}
                </>
              )}
              <RunDownloads taskId={taskId} run={{ id: run.id, status: run.status as RunView["status"], patch: run.patch ?? null, ...(run.patchDeleted ? { patchDeleted: true } : {}), ...(run.artifacts ? { artifacts: run.artifacts } : {}), ...(run.artifactsDeleted ? { artifactsDeleted: true } : {}) }} />
            </h3>
            {deleted.includes(run.id) && (
              <p className="text-xs text-amber-800" data-testid={`history-deleted-${run.phase}`}>
                {t("ga.liveLog.historyDeleted")}
              </p>
            )}
            {attempts.length > 0 && (
              <div className="text-sm" data-testid={`checks-${run.phase}`}>
                {attempts.map((a) => (
                  <div key={a.attempt} data-testid="checks-attempt">
                    {attempts.length > 1 && (
                      <p className="mt-1 text-xs font-medium text-muted-foreground">
                        {t("ga.liveLog.attempt", { n: a.attempt, time: a.startedAt ? format.time(a.startedAt, false) : "" })}
                      </p>
                    )}
                    <ul>
                      {a.lines.map((c, i) => (
                        <li key={i} className={CHECKS_STYLE[c.state]}>
                          {c.at ? t("ga.liveLog.checksLine", { time: format.time(c.at), text: c.text }) : t("ga.liveLog.checks", { text: c.text })}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
            {ciHeld.length > 0 && (
              <div className="rounded border border-amber-300 bg-amber-50 p-2 text-sm text-amber-900" data-testid={`ci-held-${run.phase}`}>
                <p className="font-medium">{t("ga.liveLog.ciHeldTitle")}</p>
                {ciHeld.map((c, i) => (
                  <p key={i} className="break-words font-mono text-xs">
                    {t("ga.liveLog.ciHeldFiles", { files: c.files })}
                  </p>
                ))}
                <p className="text-xs">{t("ga.liveLog.ciHeldHint")}</p>
              </div>
            )}
            {files.length > 0 && (
              <div data-testid={`files-${run.phase}`}>
                <p className="text-xs text-muted-foreground">{t("ga.liveLog.changedFiles", { count: files.length })}</p>
                <ul className="list-disc pl-5 text-sm font-mono">
                  {files.map((f) => (
                    <li key={f.path}>{f.path}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        );
      })}
      <div className="font-mono rounded-md border bg-muted/40 p-3" data-testid="live-log" aria-live="polite">
        <div className="mb-2 flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium">{t("ga.liveLog.title")}</h3>
          <button type="button" aria-pressed={raw} data-testid="log-raw-toggle" className="rounded border px-2 py-1 text-xs" onClick={() => setRaw((v) => !v)}>
            {raw ? t("ga.sessionView.session") : t("ga.sessionView.raw")}
          </button>
        </div>
        {loading && <p className="text-sm text-muted-foreground">{t("ga.lastRun.loading")}</p>}
        {!loading && lines.length === 0 && <p className="text-sm text-muted-foreground">{t("run.noEvents")}</p>}
        {!raw && !loading && lines.length > 0 && <SessionView lines={lines} runs={runs} />}
        {raw && (
        <ol className="max-h-96 space-y-1 overflow-y-auto text-sm" data-testid="log-raw">
          {lines.map((line, i) => {
            const d = describeEvent(line.event, t);
            const check = parseChecksLine(line.event);
            const ciHeldLine = parseCiHeldLine(line.event);
            const run = runs.find((r) => r.id === line.runId);
            return (
              <li key={i} className="flex gap-2">
                <time dateTime={line.at} className="shrink-0 whitespace-nowrap font-mono text-xs text-muted-foreground" data-testid="log-time">
                  {formatTime(line.at, timeZone, locale, isFallbackUtc)}
                </time>
                <span className="w-24 shrink-0 text-xs text-muted-foreground">{run ? phaseLabel(run.phase, t) : ""}</span>
                <span className="w-28 shrink-0 text-xs font-medium">{d.kind}</span>
                <span className={`whitespace-pre-wrap break-words ${check ? CHECKS_STYLE[check.state] : ""}${ciHeldLine ? " font-medium text-amber-900" : ""}`}>{d.text}</span>
              </li>
            );
          })}
        </ol>
        )}
        {truncated.length > 0 && <p className="mt-2 text-xs text-amber-800">{t("ga.liveLog.truncated")}</p>}
      </div>
    </div>
  );
}
