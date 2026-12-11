"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { buildSession, filterSteps, firstError, flattenSteps, formatDuration, searchSteps, type Step, type StepFilter } from "@/lib/agent-session";
import { formatTime, type LogLine } from "@/lib/merge-history";
import { useLocale, useT, useTimeZone, useIsFallbackUtc } from "@/i18n/provider";
import { phaseLabel } from "@/lib/status";

/** Soviele Schritte (die letzten) werden gezeichnet, sonst wird die Seite bei langen Läufen träge; „Frühere Schritte“ holt mehr. */
const PAGE = 300;

const KIND_KEY: Record<Step["kind"], string> = {
  message: "ga.events.agent",
  command: "ga.sessionView.command",
  read: "ga.sessionView.read",
  edit: "ga.sessionView.edit",
  file: "ga.sessionView.file",
  skill: "ga.sessionView.skill",
  mcp: "ga.sessionView.mcp",
  subagent: "ga.sessionView.subagent",
  tool: "ga.sessionView.tool",
  approval: "ga.events.approval",
  usage: "ga.events.usage",
  done: "ga.events.doneOk",
};

function hasDetail(s: Step): boolean {
  return s.kind === "command" || s.kind === "edit" || s.kind === "subagent" || s.kind === "mcp" || s.output !== undefined || s.summary.length > 120 || s.summary.includes("\n");
}

/** Strukturierte Sitzung: Schritte des Agents, aufklappbar, mit Suche, Filter und Sprung zum ersten Fehler. */
export function SessionView({ lines, runs }: { lines: LogLine[]; runs: Array<{ id: string; phase: string }> }) {
  const t = useT();
  const locale = useLocale();
  const timeZone = useTimeZone();
  const isFallbackUtc = useIsFallbackUtc();
  const [filter, setFilter] = useState<StepFilter>("all");
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [limit, setLimit] = useState(PAGE);
  const [current, setCurrent] = useState(0);
  const [focusKey, setFocusKey] = useState<string | undefined>(undefined);
  const [noError, setNoError] = useState(false);
  const listRef = useRef<HTMLOListElement>(null);

  const tree = useMemo(() => buildSession(lines), [lines]);
  const visible = useMemo(() => flattenSteps(filterSteps(tree, filter)), [tree, filter]);
  const search = useMemo(() => searchSteps(tree, query), [tree, query]);
  const matchKeys = useMemo(() => new Set(search.keys.filter((k) => visible.some((s) => s.key === k))), [search, visible]);
  const matchList = useMemo(() => visible.filter((s) => matchKeys.has(s.key)).map((s) => s.key), [visible, matchKeys]);
  const shown = visible.slice(Math.max(0, visible.length - limit));

  useEffect(() => setCurrent(0), [query, filter]);

  const jumpTo = (key: string) => {
    const index = visible.findIndex((s) => s.key === key);
    if (index >= 0 && visible.length - index > limit) setLimit(visible.length - index + 20);
    setFocusKey(key);
  };
  useEffect(() => {
    if (focusKey === undefined) return;
    const el = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-step-key]") ?? [])].find((e) => e.dataset["stepKey"] === focusKey);
    el?.scrollIntoView?.({ block: "center" });
  }, [focusKey, shown.length]);

  const toggle = (key: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const goError = () => {
    const err = firstError(filterSteps(tree, filter)) ?? firstError(tree);
    setNoError(err === undefined);
    if (err) {
      if (!visible.some((s) => s.key === err.key)) setFilter("all");
      jumpTo(err.key);
    }
  };
  const goMatch = (delta: number) => {
    if (matchList.length === 0) return;
    const next = (current + delta + matchList.length) % matchList.length;
    setCurrent(next);
    jumpTo(matchList[next] as string);
  };

  const FILTERS: Array<[StepFilter, string]> = [
    ["all", "ga.sessionView.filterAll"],
    ["commands", "ga.sessionView.filterCommands"],
    ["changes", "ga.sessionView.filterChanges"],
  ];

  return (
    <div data-testid="session-view">
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("ga.sessionView.searchPlaceholder")}
          aria-label={t("ga.sessionView.search")}
          className="rounded border bg-background px-2 py-1"
          data-testid="session-search"
        />
        {query.trim() !== "" && (
          <>
            <span data-testid="session-matches" aria-live="polite">
              {matchList.length === 0 ? t("ga.sessionView.noMatches") : t("ga.sessionView.matches", { current: current + 1, count: matchList.length })}
            </span>
            <button type="button" className="rounded border px-2 py-1" onClick={() => goMatch(-1)} disabled={matchList.length === 0}>
              {t("ga.sessionView.prev")}
            </button>
            <button type="button" className="rounded border px-2 py-1" onClick={() => goMatch(1)} disabled={matchList.length === 0}>
              {t("ga.sessionView.next")}
            </button>
          </>
        )}
        <span role="group" aria-label={t("ga.sessionView.filter")} className="flex gap-1">
          {FILTERS.map(([id, key]) => (
            <button key={id} type="button" aria-pressed={filter === id} data-testid={`session-filter-${id}`} className={`rounded border px-2 py-1 ${filter === id ? "bg-muted font-medium" : ""}`} onClick={() => setFilter(id)}>
              {t(key)}
            </button>
          ))}
        </span>
        <button type="button" className="rounded border px-2 py-1" data-testid="session-first-error" onClick={goError}>
          {t("ga.sessionView.firstError")}
        </button>
        {noError && <span className="text-muted-foreground">{t("ga.sessionView.noError")}</span>}
      </div>
      {visible.length === 0 && lines.length > 0 && <p className="text-sm text-muted-foreground">{t("ga.sessionView.empty")}</p>}
      {visible.length > shown.length && (
        <button type="button" className="mb-1 text-xs underline" onClick={() => setLimit((l) => l + PAGE)}>
          {t("ga.sessionView.showEarlier", { count: visible.length - shown.length })}
        </button>
      )}
      <ol ref={listRef} className="max-h-96 space-y-1 overflow-y-auto text-sm" data-testid="session-steps">
        {shown.map((s) => {
          const isOpen = open.has(s.key);
          const expandable = hasDetail(s);
          const run = runs.find((r) => r.id === s.runId);
          const duration = formatDuration(s.durationMs, locale);
          const label = s.kind === "done" && s.error ? t("ga.events.doneFailed") : s.kind === "usage" && s.error ? t("ga.events.limit") : t(KIND_KEY[s.kind]);
          const hit = matchKeys.has(s.key);
          return (
            <li
              key={s.key}
              data-step-key={s.key}
              data-kind={s.kind}
              data-error={s.error ? "true" : undefined}
              className={`rounded px-1 ${hit ? "bg-yellow-100" : ""} ${s.key === focusKey ? "ring-1 ring-ring" : ""} ${s.error ? "border-l-2 border-red-600" : ""}`}
              style={{ marginLeft: `${s.depth * 16}px` }}
            >
              <div className="flex gap-2">
                <time dateTime={s.at} className="shrink-0 whitespace-nowrap font-mono text-xs text-muted-foreground" data-testid="log-time">
                  {formatTime(s.at, timeZone, locale, isFallbackUtc)}
                </time>
                <span className="w-20 shrink-0 text-xs text-muted-foreground">{run ? phaseLabel(run.phase, t) : ""}</span>
                <span className={`w-28 shrink-0 text-xs font-medium ${s.error ? "text-red-800" : ""}`}>{label}</span>
                <span className="min-w-0 flex-1">
                  {expandable ? (
                    <button type="button" aria-expanded={isOpen} aria-label={`${isOpen ? t("ga.sessionView.collapse") : t("ga.sessionView.expand")}: ${s.name}`} className="text-left" onClick={() => toggle(s.key)}>
                      <span aria-hidden>{isOpen ? "▾ " : "▸ "}</span>
                      <span className={isOpen ? "whitespace-pre-wrap break-words" : "line-clamp-2 break-words"}>{s.summary}</span>
                    </button>
                  ) : (
                    <span className="whitespace-pre-wrap break-words">{s.summary}</span>
                  )}
                </span>
                {duration && (
                  <span className="shrink-0 text-xs text-muted-foreground" title={t("ga.sessionView.durationHint")} data-testid="step-duration">
                    {t("ga.sessionView.duration", { value: duration })}
                  </span>
                )}
              </div>
              {isOpen && <StepDetail step={s} />}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function StepDetail({ step }: { step: Step }) {
  const t = useT();
  const unavailable = <span className="text-muted-foreground">{t("ga.sessionView.unavailable")}</span>;
  return (
    <div className="ml-2 mt-1 space-y-1 border-l pl-2 text-xs" data-testid="step-detail">
      {step.kind === "command" && (
        <>
          <pre className="whitespace-pre-wrap break-words rounded bg-background p-1">{step.command ?? ""}</pre>
          <p>
            {t("ga.sessionView.exitCode")}: {step.exitCode === undefined ? unavailable : <Badge variant={step.exitCode === 0 ? "outline" : "destructive"}>{step.exitCode}</Badge>}
          </p>
          <div>
            {t("ga.sessionView.output")}: {step.output === undefined ? unavailable : <pre className="whitespace-pre-wrap break-words rounded bg-background p-1">{step.output}</pre>}
          </div>
        </>
      )}
      {step.kind === "edit" && (
        <>
          {step.path && <p className="font-mono">{step.path}</p>}
          {step.diff ? (
            <pre className="overflow-x-auto rounded bg-background p-1" data-testid="step-diff">
              {step.diff.map((d, i) => (
                <div key={i} className={d.sign === "+" ? "bg-green-100 text-green-900" : "bg-red-100 text-red-900"}>
                  {d.sign} {d.text}
                </div>
              ))}
            </pre>
          ) : (
            unavailable
          )}
          {step.diffTruncated && <p className="text-amber-800">{t("ga.sessionView.diffTruncated")}</p>}
        </>
      )}
      {step.kind === "mcp" && step.mcp && <p>{t("ga.sessionView.mcpCall", { server: step.mcp.server })} · {step.mcp.tool}</p>}
      {step.kind === "subagent" && step.children.length === 0 && <p className="text-muted-foreground">{t("ga.sessionView.subagentNoParent")}</p>}
      {step.kind !== "command" && step.output !== undefined && (
        <div>
          {t("ga.sessionView.output")}: <pre className="whitespace-pre-wrap break-words rounded bg-background p-1">{step.output}</pre>
        </div>
      )}
    </div>
  );
}
