import type { Id, Run, Task } from "@quine/plugin-sdk";
import { isSystemTask } from "./learning-system.js";
import { summarize, type RunUsageRecord } from "./run-usage.js";
import type { TaskView } from "./views.js";
import type { WaitReason } from "./wait-reason.js";

/**
 * Startseite „Cockpit“ (`GET /api/cockpit`): eine Antwort mit allem, was jetzt wichtig ist. Reine Funktion ohne Zugriff auf
 * Datenbank und Uhr; der Aufrufer (`app.ts`) trägt die schon nach Rechten (Entscheidung 0038) gefilterten Daten zusammen.
 *
 * Festlegungen (siehe `inbox/2026-12-11-cockpit-offene-punkte.md`):
 * - Freigabe = Aufgabe `awaiting-approval`; Rückfrage = Aufgabe `waiting-for-info`; PR bereit zum Merge = Aufgabe `in-review` mit
 *   Pull Request; aufgegebener Lauf = Aufgabe `failed` (der Server startet sie nicht von selbst neu), nicht archiviert.
 * - Gemergt = Aufgabe `done`; einen eigenen Merge-Zeitpunkt gibt es nicht, es zählt `updatedAt` (der Wechsel nach `done` ist
 *   die letzte Änderung, ein Endzustand).
 * - „Heute“ beginnt um 00:00 in der Zeitzone des Servers (`TZ`, sonst Europe/Berlin); „zuletzt gemergt“ sind die letzten 24 Stunden.
 */

export const DEFAULT_TIME_ZONE = "Europe/Berlin";
/** Höchstzahl der Einträge je Bereich (`total` nennt die volle Zahl) */
export const SECTION_LIMIT = 50;
export const MERGED_WINDOW_MS = 24 * 3_600_000;

export type NeedsYouKind = "approval" | "question" | "merge" | "abandoned";

export interface CockpitTaskRef {
  taskId: Id;
  projectId: Id;
  title: string;
  /** Ticket (`source.externalId`/`url`), falls die Aufgabe aus einem Tracker kommt */
  source: Task["source"];
}

export interface NeedsYouItem extends CockpitTaskRef {
  kind: NeedsYouKind;
  /** Seit wann (letzte Änderung der Aufgabe) */
  since: string;
  pullRequest?: { number: number; url: string };
  /** Bei `question`: Zahl der offenen Fragen */
  openQuestions?: number;
  /** Bei `merge`: warum der Auto-Merge (noch) nicht greift */
  autoMerge?: { code: string; text: string };
}
export interface RunningItem extends CockpitTaskRef {
  /** Stufe = Phase des laufenden Laufs (`plan`, `build`, `review` …) */
  stage?: Run["phase"];
  agent?: string;
  /** Genutzte Modelle (gemeldet) bzw. das gesetzte Modell; fehlt, wenn unbekannt (die CLI nimmt ihr Standardmodell) */
  models?: string[];
  startedAt?: string;
}
export interface NextItem extends CockpitTaskRef {
  status: Task["status"];
  priority: number;
  waitReason?: WaitReason;
}
export interface MergedItem extends CockpitTaskRef {
  mergedAt: string;
  pullRequest?: { number: number; url: string };
}
export interface Section<T> {
  items: T[];
  total: number;
}

export interface CockpitView {
  generatedAt: string;
  timeZone: string;
  /** Beginn von „heute“ in der Zeitzone (ISO, UTC) */
  todaySince: string;
  needsYou: Section<NeedsYouItem>;
  running: Section<RunningItem>;
  next: Section<NextItem>;
  recentlyMerged: Section<MergedItem>;
  today: {
    merged: number;
    failed: number;
    /** API-Preis der heute gemeldeten Läufe; `incomplete`: mindestens ein Lauf mit Tokens ohne Preisangabe (zählt nicht als 0) */
    apiCost: { costUsd: number; runs: number; incomplete: boolean };
  };
  /** Plätze der erreichbaren Worker und die davon belegten (nur sichtbare Jobs) */
  workers: { slots: number; busy: number; reachable: number; total: number };
}

export interface CockpitWorker {
  workerId: string;
  reachable: boolean;
  capacity: number;
  /** Nur Jobs, die der Benutzer sehen darf */
  jobs: readonly { taskId: Id }[];
}

export interface CockpitInput {
  now: Date;
  timeZone: string;
  /** Aufgaben (schon nach Rechten und Projektfilter gefiltert) */
  tasks: readonly TaskView[];
  /** Läufe der laufenden Aufgaben */
  runs: ReadonlyMap<Id, readonly Run[]>;
  /** Anzahl offener Fragen je Aufgabe in `waiting-for-info` */
  openQuestions: ReadonlyMap<Id, number>;
  /** Lauf-Kosten (schon gefiltert) */
  usage: readonly Pick<RunUsageRecord, "at" | "stage" | "tokens" | "costUsd" | "models">[];
  workers: readonly CockpitWorker[];
  /** Modelle je Lauf-ID (gemeldete bzw. gesetzte), nur für laufende Läufe */
  runModels?: ReadonlyMap<Id, readonly string[]>;
  /** Aufgaben in `done`, die als Prüfaufgabe ohne Änderung endeten: zählen nicht als gemergt */
  checkOnly?: ReadonlySet<Id>;
}

/** Gültige IANA-Zone aus `TZ`, sonst Europe/Berlin */
export function serverTimeZone(env: string | undefined = process.env["TZ"]): string {
  const name = env?.trim().replace(/^:/, "");
  if (name) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: name });
      return name;
    } catch {
      /* ungültig: Rückfall */
    }
  }
  return DEFAULT_TIME_ZONE;
}

/** Versatz der Zone gegenüber UTC (ms) zu einem Zeitpunkt */
function offsetAt(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
  const n = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second")) - Math.floor(ms / 1000) * 1000;
}

/** 00:00 des Tages von `now` in der Zeitzone, als Zeitstempel (berücksichtigt Sommerzeit-Wechsel) */
export function startOfDay(now: Date, timeZone: string): number {
  const local = new Date(now.getTime() + offsetAt(now.getTime(), timeZone));
  const midnightLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  let start = midnightLocal - offsetAt(midnightLocal, timeZone);
  // Liegt zwischen Mitternacht und `now` ein Wechsel des Versatzes, mit dem Versatz an `start` nachrechnen
  start = midnightLocal - offsetAt(start, timeZone);
  return start;
}

const ref = (t: TaskView): CockpitTaskRef => ({ taskId: t.id, projectId: t.projectId, title: t.title, source: t.source });
const byAge = (a: { since: string }, b: { since: string }): number => a.since.localeCompare(b.since);

function section<T>(items: T[]): Section<T> {
  return { items: items.slice(0, SECTION_LIMIT), total: items.length };
}

export function buildCockpit(input: CockpitInput): CockpitView {
  const nowMs = input.now.getTime();
  const todayStart = startOfDay(input.now, input.timeZone);
  const mergedSince = nowMs - MERGED_WINDOW_MS;
  // Systemaufgaben und archivierte Aufgaben erscheinen nie
  const tasks = input.tasks.filter((t) => !isSystemTask(t) && !t.archived);
  const at = (t: TaskView): number => Date.parse(t.updatedAt);

  const needs: NeedsYouItem[] = [];
  for (const t of tasks) {
    const base = { ...ref(t), since: t.updatedAt };
    if (t.status === "awaiting-approval") needs.push({ ...base, kind: "approval" });
    else if (t.status === "waiting-for-info") needs.push({ ...base, kind: "question", openQuestions: input.openQuestions.get(t.id) ?? 0 });
    else if (t.status === "in-review" && t.pullRequest) needs.push({ ...base, kind: "merge", pullRequest: t.pullRequest, ...(t.autoMerge ? { autoMerge: t.autoMerge } : {}) });
    else if (t.status === "failed") needs.push({ ...base, kind: "abandoned", ...(t.pullRequest ? { pullRequest: t.pullRequest } : {}) });
  }
  const order: Record<NeedsYouKind, number> = { approval: 0, question: 1, merge: 2, abandoned: 3 };
  needs.sort((a, b) => order[a.kind] - order[b.kind] || byAge(a, b));

  const running: RunningItem[] = tasks
    .filter((t) => t.status === "running")
    .map((t) => {
      const runs = input.runs.get(t.id) ?? [];
      const run = runs.filter((r) => r.status === "running").sort((a, b) => (a.id < b.id ? 1 : -1))[0];
      const startedAt = run?.startedAt ?? t.runningSince;
      const models = run ? (input.runModels?.get(run.id) ?? []) : [];
      return { ...ref(t), ...(run ? { stage: run.phase, agent: run.agent } : {}), ...(models.length > 0 ? { models: [...models] } : {}), ...(startedAt ? { startedAt } : {}) };
    })
    .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""));

  const next: NextItem[] = tasks
    .filter((t) => t.status === "queued" || t.status === "planning")
    .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt))
    .map((t) => ({ ...ref(t), status: t.status, priority: t.priority, ...(t.waitReason ? { waitReason: t.waitReason } : {}) }));

  const done = tasks.filter((t) => t.status === "done" && !input.checkOnly?.has(t.id));
  const merged: MergedItem[] = done
    .filter((t) => at(t) >= mergedSince)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((t) => ({ ...ref(t), mergedAt: t.updatedAt, ...(t.pullRequest ? { pullRequest: t.pullRequest } : {}) }));

  const todayUsage = summarize(input.usage.filter((u) => Date.parse(u.at) >= todayStart));
  const online = input.workers.filter((w) => w.reachable);

  return {
    generatedAt: input.now.toISOString(),
    timeZone: input.timeZone,
    todaySince: new Date(todayStart).toISOString(),
    needsYou: section(needs),
    running: section(running),
    next: section(next),
    recentlyMerged: section(merged),
    today: {
      merged: done.filter((t) => at(t) >= todayStart).length,
      failed: tasks.filter((t) => t.status === "failed" && at(t) >= todayStart).length,
      apiCost: { costUsd: todayUsage.costUsd, runs: todayUsage.runs, incomplete: todayUsage.incomplete },
    },
    workers: {
      slots: online.reduce((n, w) => n + w.capacity, 0),
      busy: online.reduce((n, w) => n + w.jobs.length, 0),
      reachable: online.length,
      total: input.workers.length,
    },
  };
}
