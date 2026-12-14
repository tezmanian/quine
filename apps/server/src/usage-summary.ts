import type { FactoryEvent, Id, Logger, Run, Task } from "@quine/plugin-sdk";
import { USAGE_STAGES, summarize, type RunUsageEntry, type UsageStage } from "./run-usage.js";
import { MAX_COMMENT, neutralize, withMarker } from "./ticket-comment.js";
import { isSystemTask } from "./learning-system.js";

/**
 * Zusammenfassung der Kosten am Ende einer Aufgabe (Entscheidung 0035, Baustein B): ein Kommentar im Ticket, einmal je Aufgabe.
 * Die Beträge sind Schätzungen zum API-Preis, keine Rechnung.
 */

const STAGE_LABEL: Record<UsageStage, string> = {
  plan: "Plan",
  "plan-review": "Planprüfung",
  build: "Umsetzung",
  "ci-fix": "CI-Reparatur",
  "conflict-fix": "Konfliktlösung",
  review: "Review",
  learner: "Lernlauf",
};

/** Betrag deutsch: `1,23 $`, `< 0,01 $` für Kleinstbeträge, `0,00 $` für null */
export function formatUsdDe(value: number): string {
  if (value > 0 && value < 0.01) return "< 0,01 $";
  return `${value.toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
}

const formatTokensDe = (n: number): string => Math.round(n).toLocaleString("de-DE");

/** Eine Zelle: Text aus Läufen ist beeinflussbar, daher entschärft und ohne Tabellen- und Zeilenzeichen */
const cell = (text: string): string => neutralize(text).replace(/[\r\n]+/g, " ").replaceAll("|", "\\|");

function formatDuration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} Min.`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} Std. ${minutes % 60} Min.`;
  return `${Math.floor(hours / 24)} Tage ${hours % 24} Std.`;
}

/** Reine Funktion: Text des Kommentars (mit Marker) */
export function ticketSummaryText(task: Pick<Task, "id" | "createdAt" | "updatedAt">, runs: readonly Pick<Run, "finishedAt">[], entries: readonly RunUsageEntry[]): string {
  const total = summarize(entries);
  const rows: string[] = [];
  for (const stage of USAGE_STAGES) {
    const own = entries.filter((e) => e.stage === stage);
    if (own.length === 0) continue;
    const t = summarize(own);
    const models = [...new Set(own.flatMap((e) => (e.models ?? []).map((m) => m.model)))].sort();
    const hasCost = own.some((e) => e.costUsd !== undefined);
    rows.push(`| ${STAGE_LABEL[stage]} | ${t.runs} | ${models.length === 0 ? "–" : cell(models.join(", "))} | ${formatTokensDe(t.tokens)} | ${hasCost ? formatUsdDe(t.costUsd) : "–"} |`);
  }
  const fixes = entries.filter((e) => e.stage === "ci-fix" || e.stage === "conflict-fix").length + Math.max(0, entries.filter((e) => e.stage === "build").length - 1);
  const ends = runs.flatMap((r) => (r.finishedAt === undefined ? [] : [Date.parse(r.finishedAt)])).filter(Number.isFinite);
  const start = Date.parse(task.createdAt);
  const end = ends.length > 0 ? Math.max(...ends) : Date.parse(task.updatedAt);
  const duration = Number.isFinite(start) && Number.isFinite(end) && end >= start ? formatDuration(end - start) : undefined;
  const lines = [
    "**Kosten dieser Aufgabe (Schätzung zum API-Preis)**",
    "",
    "| Stufe | Läufe | Modell | Tokens | API-Preis (Schätzung) |",
    "| --- | ---: | --- | ---: | ---: |",
    ...rows,
    `| **Summe** | ${total.runs} | | ${formatTokensDe(total.tokens)} | ${formatUsdDe(total.costUsd)}${total.incomplete ? " (unvollständig)" : ""} |`,
    "",
    `${duration === undefined ? "" : `Dauer: ${duration} · `}Nachbesserungen: ${fixes}`,
    "",
    `${total.incomplete ? "Für einige Läufe fehlt die Kostenangabe; die Summe ist unvollständig. " : ""}Im Abo wird nichts nach diesem Preis abgerechnet; Läufe nach diesem Kommentar sind nicht enthalten.`,
  ];
  const body = lines.join("\n");
  return withMarker(body.length > MAX_COMMENT - 200 ? `${body.slice(0, MAX_COMMENT - 200)}\n[gekürzt]` : body, "usage-summary", task.id);
}

/** Ein Teil-Ticket einer Zerlegung mit den Läufen seiner Aufgabe (`entries` fehlt, wenn es keine Aufgabe gibt) */
export interface SplitPartUsage {
  index: number;
  title: string;
  externalId: string;
  entries?: readonly RunUsageEntry[] | undefined;
}

/**
 * Reine Funktion: Kosten-Summe am Eltern-Ticket einer Zerlegung (Entscheidung 0040, Baustein C): eine Zeile für die Planung des
 * Eltern-Tickets, je Teil-Ticket eine Zeile, dazu die Gesamtsumme. Teile ohne Läufe oder ohne Preis machen die Summe „unvollständig“.
 */
export function splitSummaryText(task: Pick<Task, "id">, own: readonly RunUsageEntry[], parts: readonly SplitPartUsage[]): string {
  const row = (label: string, entries: readonly RunUsageEntry[] | undefined): { line: string; incomplete: boolean } => {
    if (entries === undefined || entries.length === 0) return { line: `| ${label} | 0 | 0 | – |`, incomplete: true };
    const t = summarize(entries);
    const hasCost = entries.some((e) => e.costUsd !== undefined);
    return { line: `| ${label} | ${t.runs} | ${formatTokensDe(t.tokens)} | ${hasCost ? formatUsdDe(t.costUsd) : "–"} |`, incomplete: t.incomplete };
  };
  const planning = own.length === 0 ? { line: "| Planung Eltern-Ticket | 0 | 0 | – |", incomplete: false } : row("Planung Eltern-Ticket", own);
  const rows = parts.map((p) => ({ ...row(`Teil ${p.index}: ${cell(p.title)} (${cell(p.externalId)})`, p.entries) }));
  const all = [...own, ...parts.flatMap((p) => p.entries ?? [])];
  const total = summarize(all);
  const incomplete = total.incomplete || planning.incomplete || rows.some((r) => r.incomplete);
  const lines = [
    "**Kosten der Zerlegung (Schätzung zum API-Preis)**",
    "",
    "| Posten | Läufe | Tokens | API-Preis (Schätzung) |",
    "| --- | ---: | ---: | ---: |",
    planning.line,
    ...rows.map((r) => r.line),
    `| **Summe** | ${total.runs} | ${formatTokensDe(total.tokens)} | ${formatUsdDe(total.costUsd)}${incomplete ? " (unvollständig)" : ""} |`,
    "",
    `${incomplete ? "Für einige Teile fehlen Läufe oder Kostenangaben; die Summe ist unvollständig. " : ""}Im Abo wird nichts nach diesem Preis abgerechnet; Läufe nach diesem Kommentar sind nicht enthalten.`,
  ];
  const body = lines.join("\n");
  return withMarker(body.length > MAX_COMMENT - 200 ? `${body.slice(0, MAX_COMMENT - 200)}\n[gekürzt]` : body, "usage-summary", task.id);
}

export interface UsageSummaryDeps {
  getTask: (id: Id) => Promise<Task | undefined>;
  listRuns: (taskId: Id) => Promise<Run[]>;
  entries: (taskId: Id) => Promise<RunUsageEntry[]>;
  enabled: (projectId: Id) => boolean;
  /** `usage.splitSummary` je Projekt (Standard aus); fehlt die Angabe, gilt aus */
  splitEnabled?: (projectId: Id) => boolean;
  /** Teil-Tickets der Zerlegung der Aufgabe (nur freigegebene, vollständige), sonst `undefined` */
  splitParts?: (taskId: Id) => Promise<{ index: number; title: string; externalId: string; taskId?: Id }[] | undefined>;
  postComment: (taskId: Id, key: string, body: string) => Promise<void>;
  log: Logger;
}

/** Hört auf `task.status` und schreibt am Ende (erledigt, abgelehnt, abgebrochen) die Zusammenfassung, je Aufgabe einmal. */
export class UsageSummary {
  constructor(private readonly deps: UsageSummaryDeps) {}

  /** Für `bus.onAny`; wirft nie */
  handle(event: FactoryEvent): Promise<void> {
    if (event.type !== "task.status" || !(event.status === "done" || event.status === "rejected" || event.status === "cancelled")) return Promise.resolve();
    return this.post(event.taskId).catch((error: unknown) => this.deps.log.warn("Kosten-Zusammenfassung konnte nicht ins Ticket geschrieben werden", { taskId: event.taskId, message: error instanceof Error ? error.message : String(error) }));
  }

  /** Schreibt die Zusammenfassung jetzt (einmal je Aufgabe, der Schlüssel schützt vor Wiederholung); Eltern-Aufgaben mit Zerlegung bekommen die Summe der Teile */
  async post(taskId: Id): Promise<void> {
    const task = await this.deps.getTask(taskId);
    if (!task || isSystemTask(task) || task.source.kind !== "tracker" || !this.deps.enabled(task.projectId)) return;
    const entries = await this.deps.entries(taskId);
    const parts = this.deps.splitEnabled?.(task.projectId) === true ? await this.deps.splitParts?.(taskId) : undefined;
    if (parts !== undefined) {
      const usage: SplitPartUsage[] = [];
      for (const p of parts) usage.push({ index: p.index, title: p.title, externalId: p.externalId, entries: p.taskId === undefined ? undefined : await this.deps.entries(p.taskId) });
      if (entries.length === 0 && usage.every((u) => (u.entries?.length ?? 0) === 0)) return;
      await this.deps.postComment(taskId, `usage-summary:${taskId}`, splitSummaryText(task, entries, usage));
      return;
    }
    if (entries.length === 0) return;
    await this.deps.postComment(taskId, `usage-summary:${taskId}`, ticketSummaryText(task, await this.deps.listRuns(taskId), entries));
  }
}
