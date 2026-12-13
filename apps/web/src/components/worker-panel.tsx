"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { useNow } from "@/components/use-now";
import { useT } from "@/i18n/provider";
import { runtimeText, type WorkerInfo } from "@/lib/worker-jobs";
import type { NetWarnings } from "@/lib/worker-net";
import { workerUsageText, type WorkerUsage } from "@/lib/worker-usage";

export interface WorkerPanelData {
  usage: WorkerUsage;
  workers: WorkerInfo[];
  /** Warnungen des Selbsttests des Sandbox-Netzes (leer = nichts zu melden) */
  net: NetWarnings;
}

/**
 * Zeile „Worker: n von m Plätzen belegt“ der Seitenleiste als Knopf (Disclosure): öffnet ein Panel mit je Worker einer Zeile und
 * darunter den Jobs. Escape schließt und gibt den Fokus zurück; Klick außerhalb und jede Navigation schließen ebenfalls.
 */
export function WorkerPanel({ data }: { data: WorkerPanelData | undefined }) {
  const pathname = usePathname();
  const t = useT();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const now = useNow(open);

  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    const onClick = (e: MouseEvent) => {
      if (root.current && e.target instanceof Node && !root.current.contains(e.target)) setOpen(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onClick);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onClick);
    };
  }, [open]);

  const netWarn = data && data.net.lines.length > 0;
  const dot = (
    <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${netWarn ? "bg-destructive" : data && data.usage.workers > 0 ? "bg-status-done" : "bg-status-plan"}`} />
  );
  if (!data) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="worker-usage">
        {dot}
        {workerUsageText(t, undefined)}
      </p>
    );
  }

  return (
    <div ref={root} className="relative">
      <button
        ref={button}
        type="button"
        className="flex w-full items-center gap-2 rounded-md py-1 text-left text-sm text-muted-foreground hover:text-foreground"
        aria-expanded={open}
        aria-controls="worker-panel"
        data-testid="worker-usage"
        onClick={() => setOpen((v) => !v)}
      >
        {dot}
        {workerUsageText(t, data.usage)}
      </button>
      {(data.net.lines.length > 0 || data.net.hint) && (
        <div className="mt-1 space-y-1 text-xs" role="status" data-testid="worker-net-warning">
          {data.net.lines.map((line) => (
            <p key={line} className="font-medium text-destructive">
              {line}
            </p>
          ))}
          {data.net.hint && <p className="text-muted-foreground">{data.net.hint}</p>}
        </div>
      )}
      {open && (
        <div id="worker-panel" className="mt-2 space-y-3 rounded-md border bg-card p-3 text-xs text-card-foreground shadow-sm" data-testid="worker-panel">
          {data.workers.length === 0 && <p className="text-muted-foreground">{t("worker.none")}</p>}
          {data.workers.map((w) => {
            const used = w.jobs.length;
            return (
              <section key={w.workerId} className="space-y-1" aria-label={w.shortName} data-testid={`worker-row-${w.workerId}`}>
                <p className="flex flex-wrap items-baseline gap-x-2">
                  <span className="font-mono font-medium">{w.shortName}</span>
                  <span className="text-muted-foreground">{w.reachable ? t(used > w.capacity ? "worker.slotsShrinking" : "worker.slots", { used, capacity: w.capacity, free: Math.max(0, w.capacity - used) }) : w.unreachable}</span>
                </p>
                {w.jobs.length > 0 && (
                  <ul className="space-y-1.5 border-l pl-2">
                    {w.jobs.map((j) => (
                      <li key={j.jobId} data-testid="worker-job">
                        <span className="font-medium">{j.kindText}</span>{" "}
                        {j.href ? (
                          <Link href={j.href} className="underline" data-testid="worker-job-link">
                            {j.ticket ? `${j.ticket} ` : ""}
                            {j.title}
                          </Link>
                        ) : (
                          <span className="font-mono">{j.taskId.slice(0, 8)}</span>
                        )}
                        <span className="block text-muted-foreground">
                          {[j.project, now ? runtimeText(t, j.startedAt, now) : undefined].filter((x) => x).join(" · ")}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
          <Link href="/workers" className="block underline" data-testid="worker-panel-all">
            {t("worker.all")}
          </Link>
        </div>
      )}
    </div>
  );
}
