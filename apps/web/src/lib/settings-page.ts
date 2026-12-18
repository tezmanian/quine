import type { SettingRow } from "@/components/settings-form";
import type { I18nCtx } from "@/i18n/ctx";
import type { TFunction } from "@/i18n/translate";
import { describeOrigin, describeProjectOrigin, fieldFromDef, formatValue, inputValue, sourceLabel, timeoutWarning } from "./settings-form";
import type { ProjectSettingEntry, SettingsView } from "./types";
import { RANDOM_WORKER_ID, CONCURRENCY_MAX, CONCURRENCY_MIN, concurrencySourceLabel, workerConcurrency, type ConcurrencySource } from "./worker-concurrency";

/*
 * Texte der Einstellungen: Der Server liefert deutsche Texte (Register in apps/server/src/settings.ts). Die Web-UI übersetzt sie über
 * Schlüssel, die aus der Kennung der Einstellung gebildet werden (`settingMessageKey` in settings-form.ts): Jeder Punkt der Kennung wird
 * zu `_`, weil `flatten()` (i18n/messages.ts) Punkte als Pfadtrenner liest. „agent.timeoutMs“ → `settings.agent_timeoutMs.label`
 * / `.description` / `.options.<wert>`; Abschnitte: `settings.group.<id>.title` / `.description`. Fehlt ein Schlüssel (neue Einstellung
 * im Register), erscheint der Servertext (`tOr`). test/settings-i18n.test.ts prüft, dass alle Einträge des Registers Schlüssel haben.
 */

/** Zeilen der globalen Seite für die Einträge eines Abschnitts (rein, damit es ohne Browser testbar ist). */
export function globalRows(view: SettingsView, sectionId: string, ctx: I18nCtx): SettingRow[] {
  const warning = timeoutWarning(view, ctx);
  return view.registry
    .filter((def) => def.section === sectionId && def.scope !== "project")
    .map((def) => {
      const field = fieldFromDef(def, ctx.t);
      const origin = describeOrigin(field, view, ctx);
      const ui = view.global[def.key]?.ui ?? null;
      return {
        ...field,
        value: ui === null ? "" : inputValue(field, ui, ctx.format),
        isSet: ui !== null,
        origin: origin.text,
        originKind: origin.kind,
        warning: def.key === "agent.timeoutMs" ? warning : undefined,
        ...(def.key === "chat.teams.publicUrl" && view.teamsMessagingEndpoint !== undefined ? { note: ctx.t("settings.teamsEndpoint", { endpoint: view.teamsMessagingEndpoint }) } : {}),
      };
    });
}

/** Zeilen der Projektseite für die Einträge eines Abschnitts. */
export function projectRows(entries: ProjectSettingEntry[], sectionId: string, ctx: I18nCtx, knownWorkers: string[] = []): SettingRow[] {
  return entries
    .filter((entry) => entry.section === sectionId)
    .map((entry) => {
      const field = fieldFromDef(entry, ctx.t);
      const origin = describeProjectOrigin(field, entry, ctx);
      return {
        ...field,
        value: entry.own === null ? "" : inputValue(field, entry.own, ctx.format),
        isSet: entry.own !== null,
        origin: origin.text,
        originKind: origin.kind,
        warning: undefined,
        ...(field.type === "string" && field.format === "worker-list" ? { knownWorkers } : {}),
      };
    });
}

export interface WorkerRow {
  workerId: string;
  /** „zuletzt gemeldet“ in der Sprache der Oberfläche */
  reportedAt: string;
  reachable: boolean;
  /** Status als Schlüssel (`workers.status.<status>`), angezeigt als Text, nie nur als Farbe */
  status: "reachable" | "unreachable";
  values: { key: string; label: string; text: string }[];
  /** Kapazität dieses Workers: Eingabe (`ui`), wirksamer Wert und Quelle (Text) */
  concurrency: { ui: number | null; effective: number; source: ConcurrencySource; sourceText: string; min: number; max: number; randomId: boolean };
  jobs: { jobId: string; taskId: string; kind: string; startedAt: string; href: string }[];
}

/** Ein Eintrag je gemeldetem Worker, jüngste Meldung zuerst, bei Gleichstand nach Kennung. */
export function workerRows(view: Pick<SettingsView, "workers" | "registry" | "workerConcurrency">, ctx: I18nCtx): WorkerRow[] {
  const sorted = [...view.workers].sort((a, b) => b.reportedAt.localeCompare(a.reportedAt) || a.workerId.localeCompare(b.workerId));
  return sorted.map((w) => ({
    workerId: w.workerId,
    reportedAt: ctx.format.dateTime(w.reportedAt),
    reachable: w.reachable,
    status: w.reachable ? "reachable" : "unreachable",
    concurrency: {
      ...workerConcurrency(w),
      sourceText: concurrencySourceLabel(workerConcurrency(w).source, ctx.t),
      min: view.workerConcurrency?.min ?? CONCURRENCY_MIN,
      max: view.workerConcurrency?.max ?? CONCURRENCY_MAX,
      randomId: RANDOM_WORKER_ID.test(w.workerId),
    },
    values: (["agent.timeoutMs"] as const).flatMap((key) => {
      const def = view.registry.find((d) => d.key === key);
      const effective = w.effective[key];
      if (!def) return [];
      const field = fieldFromDef(def, ctx.t);
      return [{ key, label: field.label, text: `${formatValue(field, effective.value, ctx)} (${sourceLabel(effective.source, ctx.t)})` }];
    }),
    jobs: (w.jobs ?? []).map((j) => ({ jobId: j.jobId, taskId: j.taskId, kind: j.kind, startedAt: ctx.format.dateTime(j.startedAt), href: `/tasks/${encodeURIComponent(j.taskId)}` })),
  }));
}

/** Ticketquelle für den Projektkopf: „GitHub Issues · Label quine“; ohne Tracker „keine Ticketquelle“. */
export function ticketSource(project: { trackerPlugin?: string | null; intakeLabel: string }, plugins: { name: string; displayName?: string }[], t: TFunction): string {
  if (!project.trackerPlugin) return t("settings.noTicketSource");
  const name = plugins.find((p) => p.name === project.trackerPlugin)?.displayName ?? project.trackerPlugin;
  return t("settings.ticketSource", { name, label: project.intakeLabel });
}

/** Der Abschnitt „Allgemein“ steht auf der Projektseite zuerst; ein gleichnamiger Registerabschnitt geht darin auf (keine zwei Karten). */
export function projectSections<S extends { id: string }>(sections: S[]): { general: boolean; others: S[] } {
  return { general: sections.some((s) => s.id === "general"), others: sections.filter((s) => s.id !== "general") };
}
