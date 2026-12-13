import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger } from "@quine/plugin-sdk";
import type { LearningEvents } from "./learning-events.js";

/**
 * Trefferquote der Reviews (Entscheidung 0033, 0036): je Review des Review-Agenten (Lauf/Commit) die Zahl der Befunde, der Ausgang
 * und der Reviewer-Agent, in `<dataDir>/review-stats.json` (Version 1, atomar über eine Schreibkette wie `learning-events.json`;
 * kaputte Datei = leer mit Warnung). Nur der Server schreibt sie.
 *
 * „Übersehen“ (`missed`) heißt: Ein Review ohne wichtige Befunde (und nicht ungültig) war, gemessen am Ergebnis, zu optimistisch:
 *  - `ci`: die CI desselben oder des nächsten Kopfs ist rot (echte Reparatur nötig; keine bekannten Wackler, keine fremden Tests),
 *  - `human`: ein Mensch fordert Änderungen an,
 *  - `fix-ticket`: binnen 7 Tagen nach dem Merge entsteht ein Fix-Ticket, das den PR ausdrücklich nennt (`#<nr>` oder PR-URL).
 * Je Review höchstens einmal; der Merker wird vor dem Ereignis `review-missed` gesetzt (lieber ein Ereignis zu wenig als zu viel).
 * Die Messung läuft unabhängig von `learning.mode`; bei `off` entsteht nur kein Ereignis.
 */

export const MISSED_KINDS = ["ci", "human", "fix-ticket"] as const;
export type MissedKind = (typeof MISSED_KINDS)[number];
export const OUTCOMES = ["fix", "replan", "hint", "none"] as const;
export type ReviewOutcome = (typeof OUTCOMES)[number];

export const RETENTION_DAYS = 90;
export const MAX_REVIEWS_PER_PROJECT = 2000;
export const FIX_WINDOW_DAYS = 7;
export const DEFAULT_STATS_WEEKS = 12;
export const MAX_STATS_WEEKS = 26;
export const UNKNOWN_AGENT = "unbekannt";
const DAY_MS = 86_400_000;

const reviewSchema = z.object({
  runId: z.string(),
  taskId: z.string(),
  projectId: z.string(),
  pr: z.number().int().min(1).optional(),
  commit: z.string(),
  at: z.string(),
  agentId: z.string().optional(),
  important: z.number().int().min(0),
  minor: z.number().int().min(0),
  outcome: z.enum(OUTCOMES),
  /** Ungültiges Review (Hinweis statt Befunde): zählt als Review, aber nie als „keine Befunde“ */
  invalid: z.boolean().optional(),
  missed: z.object({ kind: z.enum(MISSED_KINDS), at: z.string(), ref: z.string() }).optional(),
});
export type StoredReviewStat = z.infer<typeof reviewSchema>;

const windowSchema = z.object({ projectId: z.string(), taskId: z.string(), runId: z.string(), pr: z.number().int().min(1), mergedAt: z.string() });
const stateSchema = z.object({
  version: z.literal(1).default(1),
  reviews: z.array(reviewSchema).default([]),
  windows: z.array(windowSchema).default([]),
});
type State = z.infer<typeof stateSchema>;

export interface RecordReviewInput {
  runId: Id;
  taskId: Id;
  projectId: Id;
  pr?: number;
  commit: string;
  agentId?: string;
  important: number;
  minor: number;
  outcome: ReviewOutcome;
  invalid?: boolean;
}

export interface ReviewStatsDeps {
  dataDir: string;
  now: () => Date;
  log: Logger;
  learning?: Pick<LearningEvents, "record">;
}

// ---- reine Funktionen ------------------------------------------------------------

/** Montag (UTC, 00:00) der ISO-Woche als `JJJJ-Www`, Jahr = ISO-Wochenjahr. */
export function isoWeek(date: Date): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day); // Donnerstag der Woche
  const yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((d.getTime() - yearStart) / DAY_MS + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** Ein Review „ohne Befunde“ im Sinne der Messung: gültig und keine wichtigen Befunde. */
export const isClean = (r: Pick<StoredReviewStat, "important" | "invalid">): boolean => r.important === 0 && r.invalid !== true;

/** Übernommen = der Review hat eine Nachbesserung oder Neuplanung ausgelöst (bei `advise` nur eine Näherung: `hint`). */
export const isAdopted = (r: Pick<StoredReviewStat, "outcome">): boolean => r.outcome === "fix" || r.outcome === "replan";

export interface WeekStat {
  week: string;
  reviews: number;
  findings: { important: number; minor: number };
  adopted: number;
  ignored: number;
  missed: number;
}
export interface AgentStat {
  agentId: string;
  name: string;
  reviews: number;
  findings: { important: number; minor: number };
  adopted: number;
  missed: number;
  /** Fehlt ohne Reviews ohne wichtige Befunde (Nenner 0) */
  hitRate?: number;
}

/** Die letzten `weeks` Kalenderwochen bis einschließlich der von `now`, älteste zuerst (auch leere Wochen). */
export function lastWeeks(now: Date, weeks: number): string[] {
  const out: string[] = [];
  for (let i = weeks - 1; i >= 0; i--) out.push(isoWeek(new Date(now.getTime() - i * 7 * DAY_MS)));
  return out;
}

export function aggregateWeeks(reviews: readonly StoredReviewStat[], now: Date, weeks: number): WeekStat[] {
  const rows = new Map<string, WeekStat>(lastWeeks(now, weeks).map((week) => [week, { week, reviews: 0, findings: { important: 0, minor: 0 }, adopted: 0, ignored: 0, missed: 0 }]));
  for (const r of reviews) {
    const row = rows.get(isoWeek(new Date(r.at)));
    if (!row) continue;
    row.reviews++;
    row.findings.important += r.important;
    row.findings.minor += r.minor;
    if (isAdopted(r)) row.adopted++;
    else if (r.important + r.minor > 0) row.ignored++;
    if (r.missed) row.missed++;
  }
  return [...rows.values()];
}

export function aggregateAgents(reviews: readonly StoredReviewStat[], now: Date, weeks: number, nameOf: (agentId: string) => string): AgentStat[] {
  const inRange = new Set(lastWeeks(now, weeks));
  const rows = new Map<string, { stat: AgentStat; clean: number; cleanMissed: number }>();
  for (const r of reviews) {
    if (!inRange.has(isoWeek(new Date(r.at)))) continue;
    const id = r.agentId ?? UNKNOWN_AGENT;
    let row = rows.get(id);
    if (!row) rows.set(id, (row = { stat: { agentId: id, name: nameOf(id), reviews: 0, findings: { important: 0, minor: 0 }, adopted: 0, missed: 0 }, clean: 0, cleanMissed: 0 }));
    row.stat.reviews++;
    row.stat.findings.important += r.important;
    row.stat.findings.minor += r.minor;
    if (isAdopted(r)) row.stat.adopted++;
    if (r.missed) row.stat.missed++;
    if (isClean(r)) {
      row.clean++;
      if (r.missed) row.cleanMissed++;
    }
  }
  return [...rows.values()]
    .map(({ stat, clean, cleanMissed }) => (clean > 0 ? { ...stat, hitRate: 1 - cleanMissed / clean } : stat))
    .sort((a, b) => b.reviews - a.reviews || a.agentId.localeCompare(b.agentId));
}

/** Prüft, ob Text den PR ausdrücklich nennt: `#<nr>` (nicht `#<nr>5`, nicht `x#12`) oder `<repo>/pull/<nr>`. Keine Textähnlichkeit. */
export function mentionsPullRequest(text: string, pr: number, repoUrl?: string): boolean {
  if (new RegExp(`(?<![\\w&/])#${pr}(?!\\d)`).test(text)) return true;
  if (repoUrl !== undefined) {
    const base = repoUrl.replace(/\/+$/, "").replace(/\.git$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`${base}/pull/${pr}(?!\\d)`, "i").test(text)) return true;
  }
  return false;
}

/** Fix-Ticket: Label `bug`/`fix` oder Titel beginnt mit fix/bugfix/hotfix. Annahme, siehe inbox. */
export const FIX_TITLE_PATTERN = /^\s*(?:\[[^\]]*\]\s*)?(?:bug\s?fix|hotfix|fix)(?![a-z0-9])/i;
export const FIX_LABELS: readonly string[] = ["bug", "fix"];
export function isFixTicket(title: string, labels: readonly string[]): boolean {
  return labels.some((l) => FIX_LABELS.includes(l.toLowerCase())) || FIX_TITLE_PATTERN.test(title);
}

/** Erste Datei, die im Text erkennbar ist (Pfad mit Endung); sonst `undefined`. */
export function fileInText(text: string): string | undefined {
  return /(?<![\w./-])((?:[\w@.-]+\/)+[\w.-]+\.[A-Za-z][A-Za-z0-9]{0,5})(?![\w/])/.exec(text)?.[1];
}

const KIND_TEXT: Record<MissedKind, string> = {
  ci: "CI danach rot",
  human: "Mensch fordert Änderungen",
  "fix-ticket": "Fix-Ticket nach dem Merge",
};

const weekStatSchema = z.object({
  week: z.string(),
  reviews: z.number().int(),
  findings: z.object({ important: z.number().int(), minor: z.number().int() }),
  adopted: z.number().int(),
  ignored: z.number().int(),
  missed: z.number().int(),
});
const agentStatSchema = z.object({
  agentId: z.string(),
  name: z.string(),
  reviews: z.number().int(),
  findings: z.object({ important: z.number().int(), minor: z.number().int() }),
  adopted: z.number().int(),
  missed: z.number().int(),
  hitRate: z.number().min(0).max(1).optional(),
});
export const reviewStatsOverviewSchema = z.object({ projectId: z.string(), weeks: z.array(weekStatSchema), agents: z.array(agentStatSchema) });
export type ReviewStatsOverview = z.infer<typeof reviewStatsOverviewSchema>;

export class ReviewStats {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: ReviewStatsDeps) {
    this.file = join(deps.dataDir, "review-stats.json");
  }

  /** Hält ein Review fest (ein Eintrag je Lauf; ein zweiter Aufruf mit derselben Lauf-ID ersetzt Zahlen, behält den Merker). Wirft nie. */
  async recordReview(input: RecordReviewInput): Promise<void> {
    try {
      const at = this.deps.now().toISOString();
      await this.mutate((s) => {
        const entry: StoredReviewStat = {
          runId: input.runId, taskId: input.taskId, projectId: input.projectId, ...(input.pr === undefined ? {} : { pr: input.pr }), commit: input.commit, at,
          ...(input.agentId === undefined ? {} : { agentId: input.agentId }), important: input.important, minor: input.minor, outcome: input.outcome, ...(input.invalid ? { invalid: true } : {}),
        };
        const i = s.reviews.findIndex((r) => r.runId === input.runId);
        if (i >= 0) s.reviews[i] = { ...entry, at: s.reviews[i]!.at, ...(s.reviews[i]!.missed ? { missed: s.reviews[i]!.missed! } : {}) };
        else s.reviews.push(entry);
        this.prune(s);
      });
    } catch (error) {
      this.warn("Review-Kennzahl konnte nicht festgehalten werden", error);
    }
  }

  /**
   * Rote CI mit nötiger Reparatur (nicht bei Wacklern oder fremden Tests; das prüft der Aufrufer) am Kopf `headSha`:
   * Das Review desselben Kopfs, sonst das jüngste der Aufgabe (der vorherige Kopf), ohne wichtige Befunde wird als übersehen gemeldet.
   */
  async noteCiRed(taskId: Id, headSha: string, failedNames: readonly string[]): Promise<void> {
    try {
      await this.chain;
      const mine = (await this.load()).reviews.filter((r) => r.taskId === taskId);
      const target = mine.find((r) => r.commit === headSha) ?? latest(mine);
      if (!target || !isClean(target) || target.missed) return;
      const names = failedNames.slice(0, 5).join(", ");
      await this.markMissed(target.runId, "ci", `${headSha.slice(0, 12)}`, `Review ohne wichtige Befunde (Commit ${target.commit.slice(0, 12)}), danach rote CI am Kopf ${headSha.slice(0, 12)}${names === "" ? "" : `: ${names}`}`);
    } catch (error) {
      this.warn("Kennzahl „übersehen“ (CI) konnte nicht ausgewertet werden", error);
    }
  }

  /** Änderungswunsch eines Menschen (der Aufrufer filtert `review-agent`/`fix`): das jüngste Review der Aufgabe ohne wichtige Befunde war übersehen. */
  async noteHumanChanges(taskId: Id, comment: string): Promise<void> {
    try {
      await this.chain;
      const target = latest((await this.load()).reviews.filter((r) => r.taskId === taskId));
      if (!target || !isClean(target) || target.missed) return;
      const file = fileInText(comment);
      await this.markMissed(target.runId, "human", "änderungswunsch", `Review ohne wichtige Befunde (Commit ${target.commit.slice(0, 12)}), danach Änderungswunsch eines Menschen${file ? ` (Datei ${file})` : ""}: ${comment}`);
    } catch (error) {
      this.warn("Kennzahl „übersehen“ (Änderungswunsch) konnte nicht ausgewertet werden", error);
    }
  }

  /** PR gemergt: Beobachtungsfenster von 7 Tagen, wenn das jüngste Review der Aufgabe gültig ohne wichtige Befunde war. Räumt abgelaufene Fenster auf. */
  async noteMerged(taskId: Id, pr: number, at: Date = this.deps.now()): Promise<void> {
    try {
      await this.chain;
      const target = latest((await this.load()).reviews.filter((r) => r.taskId === taskId));
      await this.mutate((s) => {
        this.prune(s);
        if (!target || !isClean(target) || target.missed) return;
        s.windows = s.windows.filter((w) => !(w.projectId === target.projectId && w.pr === pr));
        s.windows.push({ projectId: target.projectId, taskId, runId: target.runId, pr, mergedAt: at.toISOString() });
      });
    } catch (error) {
      this.warn("Beobachtungsfenster nach dem Merge konnte nicht angelegt werden", error);
    }
  }

  /** Neues Ticket im Projekt: nennt es einen PR im Fenster ausdrücklich und ist es ein Fix-Ticket, gilt das Review als übersehen. */
  async noteTicket(projectId: Id, ticket: { ref: string; title: string; body: string; labels: readonly string[] }, repoUrl?: string): Promise<void> {
    try {
      await this.chain;
      const now = this.deps.now().getTime();
      const open = (await this.load()).windows.filter((w) => w.projectId === projectId && now - Date.parse(w.mergedAt) <= FIX_WINDOW_DAYS * DAY_MS);
      if (open.length === 0 || !isFixTicket(ticket.title, ticket.labels)) return;
      const text = `${ticket.title}\n${ticket.body}`;
      for (const w of open) {
        if (!mentionsPullRequest(text, w.pr, repoUrl)) continue;
        const review = (await this.load()).reviews.find((r) => r.runId === w.runId);
        await this.mutate((s) => {
          s.windows = s.windows.filter((x) => !(x.projectId === w.projectId && x.pr === w.pr));
        });
        if (!review || review.missed) continue;
        await this.markMissed(w.runId, "fix-ticket", ticket.ref, `Review ohne wichtige Befunde (Commit ${review.commit.slice(0, 12)}), nach dem Merge von PR #${w.pr} entstand das Fix-Ticket „${ticket.title}“`);
      }
    } catch (error) {
      this.warn("Kennzahl „übersehen“ (Fix-Ticket) konnte nicht ausgewertet werden", error);
    }
  }

  /** Alle Reviews eines Projekts (Kopie), älteste zuerst. */
  async list(projectId: Id): Promise<StoredReviewStat[]> {
    await this.chain;
    return structuredClone((await this.load()).reviews.filter((r) => r.projectId === projectId));
  }

  async overview(projectId: Id, weeks: number, nameOf: (agentId: string) => string): Promise<{ weeks: WeekStat[]; agents: AgentStat[] }> {
    const reviews = await this.list(projectId);
    const now = this.deps.now();
    return { weeks: aggregateWeeks(reviews, now, weeks), agents: aggregateAgents(reviews, now, weeks, nameOf) };
  }

  /** Erst der Merker (gespeichert), dann das Ereignis; ein Fehler beim Speichern verhindert das Ereignis. */
  private async markMissed(runId: Id, kind: MissedKind, ref: string, text: string): Promise<void> {
    let projectId: Id | undefined;
    let taskId: Id | undefined;
    let pr: number | undefined;
    await this.mutate((s) => {
      const r = s.reviews.find((x) => x.runId === runId);
      if (!r || r.missed) return;
      r.missed = { kind, at: this.deps.now().toISOString(), ref };
      projectId = r.projectId;
      taskId = r.taskId;
      pr = r.pr;
    });
    if (projectId === undefined || taskId === undefined) return;
    await this.deps.learning?.record(projectId, { source: "review-missed", text: `${KIND_TEXT[kind]}: ${text}`, ref: { taskId, runId, ...(pr === undefined ? {} : { pr }) } });
  }

  private prune(s: State): void {
    const cutoff = this.deps.now().getTime() - RETENTION_DAYS * DAY_MS;
    s.reviews = s.reviews.filter((r) => !(Date.parse(r.at) < cutoff));
    const perProject = new Map<string, number>();
    for (const r of [...s.reviews].reverse()) perProject.set(r.projectId, (perProject.get(r.projectId) ?? 0) + 1);
    const seen = new Map<string, number>();
    s.reviews = s.reviews.filter((r) => {
      const left = perProject.get(r.projectId) ?? 0;
      const n = (seen.get(r.projectId) ?? 0) + 1;
      seen.set(r.projectId, n);
      return left - n < MAX_REVIEWS_PER_PROJECT;
    });
    const now = this.deps.now().getTime();
    s.windows = s.windows.filter((w) => now - Date.parse(w.mergedAt) <= FIX_WINDOW_DAYS * DAY_MS);
  }

  private warn(text: string, error: unknown): void {
    this.deps.log.warn(text, { message: error instanceof Error ? error.message : String(error) });
  }

  private load(): Promise<State> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("review-stats.json konnte nicht gelesen werden; es gilt: leer", { message: String(error) });
      return { version: 1, reviews: [], windows: [] };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("review-stats.json ist beschädigt und wird ignoriert; es gilt: leer", { message: error instanceof Error ? error.message : String(error) });
      return { version: 1, reviews: [], windows: [] };
    }
  }

  private mutate(fn: (state: State) => void): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

/** Das zuletzt festgehaltene Review (bei gleicher Zeit gewinnt das spätere in der Liste). */
function latest(reviews: readonly StoredReviewStat[]): StoredReviewStat | undefined {
  let best: StoredReviewStat | undefined;
  for (const r of reviews) if (!best || Date.parse(r.at) >= Date.parse(best.at)) best = r;
  return best;
}
