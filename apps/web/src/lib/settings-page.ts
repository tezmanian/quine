import type { SettingRow } from "@/components/settings-form";
import { SOURCE_LABELS, describeOrigin, describeProjectOrigin, fieldFromDef, formatValue, inputValue, timeoutWarning, toDisplay } from "./settings-form";
import type { ProjectSettingEntry, SettingsView } from "./types";

/** Zeilen der globalen Seite für die Einträge eines Abschnitts (rein, damit es ohne Browser testbar ist). */
export function globalRows(view: SettingsView, sectionId: string): SettingRow[] {
  const warning = timeoutWarning(view);
  return view.registry
    .filter((def) => def.section === sectionId && def.scope !== "project")
    .map((def) => {
      const field = fieldFromDef(def);
      const origin = describeOrigin(field, view);
      const ui = view.global[def.key]?.ui ?? null;
      return {
        ...field,
        value: ui === null ? "" : inputValue(field, ui),
        isSet: ui !== null,
        origin: origin.text,
        originKind: origin.kind,
        warning: def.key === "agent.timeoutMs" ? warning : undefined,
      };
    });
}

/** Zeilen der Projektseite für die Einträge eines Abschnitts. */
export function projectRows(entries: ProjectSettingEntry[], sectionId: string): SettingRow[] {
  return entries
    .filter((entry) => entry.section === sectionId)
    .map((entry) => {
      const field = fieldFromDef(entry);
      const origin = describeProjectOrigin(field, entry);
      return {
        ...field,
        value: entry.own === null ? "" : inputValue(field, entry.own),
        isSet: entry.own !== null,
        origin: origin.text,
        originKind: origin.kind,
        warning: undefined,
      };
    });
}

export interface WorkerRow {
  workerId: string;
  /** „zuletzt gemeldet“, de-DE */
  reportedAt: string;
  reachable: boolean;
  /** Status als Text, nie nur als Farbe */
  status: "erreichbar" | "nicht erreichbar";
  values: { key: string; label: string; text: string }[];
  jobs: { jobId: string; taskId: string; kind: string; startedAt: string; href: string }[];
}

/** Ein Eintrag je gemeldetem Worker, jüngste Meldung zuerst, bei Gleichstand nach Kennung. */
export function workerRows(view: Pick<SettingsView, "workers" | "registry">): WorkerRow[] {
  const sorted = [...view.workers].sort((a, b) => b.reportedAt.localeCompare(a.reportedAt) || a.workerId.localeCompare(b.workerId));
  return sorted.map((w) => ({
    workerId: w.workerId,
    reportedAt: new Date(w.reportedAt).toLocaleString("de-DE"),
    reachable: w.reachable,
    status: w.reachable ? "erreichbar" : "nicht erreichbar",
    values: (["worker.concurrency", "agent.timeoutMs"] as const).flatMap((key) => {
      const def = view.registry.find((d) => d.key === key);
      const effective = w.effective[key];
      if (!def) return [];
      const field = fieldFromDef(def);
      return [{ key, label: field.label, text: `${formatValue(field, effective.value)} (${SOURCE_LABELS[effective.source]})` }];
    }),
    jobs: (w.jobs ?? []).map((j) => ({ jobId: j.jobId, taskId: j.taskId, kind: j.kind, startedAt: new Date(j.startedAt).toLocaleString("de-DE"), href: `/tasks/${encodeURIComponent(j.taskId)}` })),
  }));
}

/** Ticketquelle für den Projektkopf: „GitHub Issues · Label quine“; ohne Tracker „keine Ticketquelle“. */
export function ticketSource(project: { trackerPlugin?: string | null; intakeLabel: string }, plugins: { name: string; displayName?: string }[]): string {
  if (!project.trackerPlugin) return "keine Ticketquelle";
  const name = plugins.find((p) => p.name === project.trackerPlugin)?.displayName ?? project.trackerPlugin;
  return `${name} · Label ${project.intakeLabel}`;
}

/** Der Abschnitt „Allgemein“ steht auf der Projektseite zuerst; ein gleichnamiger Registerabschnitt geht darin auf (keine zwei Karten). */
export function projectSections<S extends { id: string }>(sections: S[]): { general: boolean; others: S[] } {
  return { general: sections.some((s) => s.id === "general"), others: sections.filter((s) => s.id !== "general") };
}
