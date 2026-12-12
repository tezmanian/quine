"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { useT } from "@/i18n/provider";
import { phaseLabel, runStatusLabel } from "@/lib/status";
import { TASK_SECTIONS, sectionId, taskViewHref, type TaskSection, type TaskViewParams } from "@/lib/task-view-params";

export interface NavRun {
  id: string;
  phase: string;
  status: string;
}

/**
 * Auswahl von Lauf und Abschnitt (Live-Log, Plan, Review) auf der Aufgabenseite. Die Wahl steht nur in der URL (`?run=`, `?section=`):
 * `router.replace` ohne Scrollsprung, also kein eigener Zustand, den Live-Updates überschreiben könnten. Beim Öffnen und bei jeder
 * Änderung des Abschnitts wird zu ihm gesprungen.
 */
export function TaskViewNav({ taskId, runs, view, sections }: { taskId: string; runs: NavRun[]; view: TaskViewParams; sections: readonly TaskSection[] }) {
  const t = useT();
  const router = useRouter();
  const go = (next: TaskViewParams) => router.replace(taskViewHref(taskId, next), { scroll: false });

  useEffect(() => {
    if (view.section) document.getElementById(sectionId(view.section))?.scrollIntoView({ block: "start" });
  }, [view.section]);

  return (
    <nav className="flex flex-wrap items-center gap-3 text-sm" aria-label={t("taskView.label")} data-testid="task-view-nav">
      <div role="group" aria-label={t("taskView.sections")} className="inline-flex overflow-hidden rounded-md border">
        {TASK_SECTIONS.filter((s) => sections.includes(s)).map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={view.section === s}
            data-testid={`section-${s}`}
            onClick={() => go({ ...view, section: s })}
            className={`px-3 py-1.5 ${view.section === s ? "bg-zinc-900 text-white" : "bg-background hover:bg-zinc-100"}`}
          >
            {t(`taskView.section.${s}`)}
          </button>
        ))}
      </div>
      {runs.length > 1 && (
        <label className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">{t("taskView.run")}</span>
          <select
            value={view.run ?? ""}
            onChange={(e) => go({ ...(view.section ? { section: view.section } : {}), ...(e.target.value === "" ? {} : { run: e.target.value }) })}
            className="h-8 rounded-md border bg-background px-2 text-sm"
            data-testid="run-select"
          >
            <option value="">{t("taskView.allRuns")}</option>
            {runs.map((r, i) => (
              <option key={r.id} value={r.id}>
                {`${i + 1}. ${phaseLabel(r.phase, t)} (${runStatusLabel(r.status, t)})`}
              </option>
            ))}
          </select>
        </label>
      )}
    </nav>
  );
}
