import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import { AUDIT_FORMATS } from "./audit-parsers.js";

/**
 * Speicher der Qualitäts-Scorecard: `<dataDir>/quality.json` (atomar über Temp-Datei und `rename`, ein Schreiber im Prozess).
 * Gehört zu dieser Installation und ist nicht Teil von Export und Import (wie `auto-merge.json`, Entscheidung 0024).
 * Eine fehlende oder kaputte Datei bedeutet „nichts gemerkt“ (Warnung im Log, nie ein Blocker).
 */

export const CHECK_IDS = ["coverage", "lint", "bundle", "audit", "docs"] as const;
export type CheckId = (typeof CHECK_IDS)[number];
export const LEVELS = ["info", "warn", "block"] as const;
export type Level = (typeof LEVELS)[number];

/** Höchstzahl gespeicherter Basis-Stände (Commits von main) je Projekt */
export const MAX_BASELINES = 50;
/** Der Verlauf reicht so viele Tage zurück */
export const HISTORY_DAYS = 30;
/** Höchstzahl der Köpfe je Aufgabe, deren Ergebnis gehalten wird */
export const MAX_HEADS_PER_TASK = 5;
/** Höchstzahl gemerkter Plan-Flags je Aufgabe (die jüngsten bleiben) */
const MAX_PLAN_FLAGS_PER_TASK = 10;
const MAX_PLAN_FLAGS = 200;
/** Höchstzahl der Messpunkte je Tag und Projekt */
const MAX_POINTS_PER_DAY = 500;

/** Obergrenze der Rohausgabe des Audit-Befehls im Worker-Body (der Worker hält höchstens 64 KiB; Puffer für Schwärzung) */
export const MAX_AUDIT_OUTPUT = 100_000;

/** Rohwert einer Prüfung, wie der Worker ihn misst (noch ohne Bewertung) */
export const measureSchema = z.object({
  id: z.enum(CHECK_IDS),
  /** `ok` = gemessen, `error` = Befehl fehlgeschlagen oder Zeitgrenze, `skipped` = nicht messbar (kein Bericht, kein Befehl, kein Netz) */
  state: z.enum(["ok", "error", "skipped"]),
  value: z.number().finite().optional(),
  items: z.array(z.string().max(200)).max(500).optional(),
  /** Nur `docs`: geänderte Dateien der öffentlichen Oberfläche (API-Routen, Einstellungen, Plugin-SDK, MCP-Tools); fehlt bei alten Workern */
  surface: z.array(z.string().max(200)).max(500).optional(),
  detail: z.string().max(500).optional(),
  /** Nur `audit`: Format, in dem `items` gebildet sind (fehlt bei Ständen und Workern vor Baustein D = altes Schlüsselformat) */
  format: z.enum(AUDIT_FORMATS).optional(),
  /** Nur `audit`, nur vom Worker: geschwärzte Rohausgabe (stdout) des Befehls; der Server liest sie und speichert sie nicht */
  output: z.string().max(MAX_AUDIT_OUTPUT).optional(),
  /** Nur `audit`, nur vom Worker: Exit-Code des Befehls */
  code: z.number().int().optional(),
  /** Nur `audit`, nur vom Worker: Die Ausgabe wurde vom Worker abgeschnitten und ist unvollständig */
  truncated: z.boolean().optional(),
});
export type Measure = z.infer<typeof measureSchema>;

export const evaluatedSchema = z.object({
  id: z.enum(CHECK_IDS),
  level: z.enum(LEVELS),
  status: z.enum(["green", "red", "skipped"]),
  value: z.number().optional(),
  previous: z.number().optional(),
  detail: z.string().optional(),
});
export type Evaluated = z.infer<typeof evaluatedSchema>;

const resultSchema = z.object({
  head: z.string(),
  at: z.string(),
  projectId: z.string(),
  runId: z.string().optional(),
  measures: z.array(measureSchema),
  checks: z.array(evaluatedSchema),
  /** Anteil grüner Prüfungen in Prozent (ohne übersprungene); fehlt, wenn keine Prüfung bewertet wurde */
  health: z.number().optional(),
  /** Der Kommentar im PR wurde für diesen Kopf geschrieben */
  commented: z.boolean().default(false),
});
export type StoredResult = z.infer<typeof resultSchema>;

const baselineSchema = z.object({ sha: z.string(), at: z.string(), measures: z.array(measureSchema) });
export type Baseline = z.infer<typeof baselineSchema>;

const stateSchema = z.object({
  baselines: z.record(z.array(baselineSchema)).default({}),
  results: z.record(z.record(resultSchema)).default({}),
  /** je Projekt und Tag: Messpunkte (`<aufgabe>:<kopf>` → grün/rot) */
  history: z.record(z.record(z.record(z.object({ green: z.number().int().min(0), red: z.number().int().min(0) })))).default({}),
  /** Seit wann der Auto-Merge auf das Ergebnis eines Kopfes wartet */
  waiting: z.record(z.object({ head: z.string(), since: z.string() })).default({}),
  /** Flag `behaviorChange` je Plan-ID (vom Planer gemeldet; gehört nicht zum gespeicherten Plan, SDK und Schema bleiben unverändert) */
  planFlags: z.record(z.object({ taskId: z.string(), behaviorChange: z.boolean() })).default({}),
});
export type QualityState = z.infer<typeof stateSchema>;

const msg = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0]?.slice(0, 300) ?? "";

export interface HistoryDay {
  date: string;
  health: number;
}

export class QualityStore {
  private state: QualityState | undefined;
  private loading: Promise<QualityState> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger; now: () => Date }) {
    this.file = join(deps.dataDir, "quality.json");
  }

  // ---- Lesen -------------------------------------------------------------------

  /** Der jüngste gespeicherte Stand von main des Projekts (oder `undefined`) */
  async latestBaseline(projectId: string): Promise<Baseline | undefined> {
    const list = (await this.load()).baselines[projectId];
    const last = list?.[list.length - 1];
    return last === undefined ? undefined : structuredClone(last);
  }

  async baselines(projectId: string): Promise<Baseline[]> {
    return structuredClone((await this.load()).baselines[projectId] ?? []);
  }

  async result(taskId: string, head: string): Promise<StoredResult | undefined> {
    const r = (await this.load()).results[taskId]?.[head];
    return r === undefined ? undefined : structuredClone(r);
  }

  /** Das jüngste Ergebnis der Aufgabe (nach Messzeitpunkt) */
  async latestResult(taskId: string): Promise<StoredResult | undefined> {
    const all = Object.values((await this.load()).results[taskId] ?? {});
    const last = all.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
    return last === undefined ? undefined : structuredClone(last);
  }

  async waitingOf(taskId: string): Promise<{ head: string; since: string } | undefined> {
    const w = (await this.load()).waiting[taskId];
    return w === undefined ? undefined : { ...w };
  }

  /** `behaviorChange` des Plans (`undefined` = unbekannt) */
  async planFlag(planId: string): Promise<boolean | undefined> {
    return (await this.load()).planFlags[planId]?.behaviorChange;
  }

  /** Verlauf der letzten 30 Tage (aufsteigend, nur Tage mit Messpunkten) */
  async history(projectId: string): Promise<HistoryDay[]> {
    const days = (await this.load()).history[projectId] ?? {};
    const from = this.dayKey(HISTORY_DAYS - 1);
    const out: HistoryDay[] = [];
    for (const date of Object.keys(days).sort()) {
      if (date < from) continue;
      let green = 0;
      let red = 0;
      for (const p of Object.values(days[date] ?? {})) {
        green += p.green;
        red += p.red;
      }
      if (green + red > 0) out.push({ date, health: Math.round((green / (green + red)) * 100) });
    }
    return out;
  }

  // ---- Schreiben ---------------------------------------------------------------

  /** Ergebnis speichern (ersetzt das gleiche Paar Aufgabe/Kopf, behält `commented`) und einen Messpunkt für den Verlauf eintragen */
  saveResult(taskId: string, result: Omit<StoredResult, "commented">): Promise<StoredResult> {
    let saved: StoredResult | undefined;
    return this.mutate((s) => {
      const heads = (s.results[taskId] ??= {});
      const old = heads[result.head];
      saved = { ...result, commented: old?.commented ?? false };
      heads[result.head] = saved;
      const keep = Object.values(heads).sort((a, b) => b.at.localeCompare(a.at)).slice(0, MAX_HEADS_PER_TASK);
      s.results[taskId] = Object.fromEntries(keep.map((r) => [r.head, r]));
      delete s.waiting[taskId];
      const green = result.checks.filter((c) => c.status === "green").length;
      const red = result.checks.filter((c) => c.status === "red").length;
      if (green + red > 0) {
        const day = this.dayKey(0);
        const days = ((s.history[result.projectId] ??= {})[day] ??= {});
        if (Object.keys(days).length < MAX_POINTS_PER_DAY || `${taskId}:${result.head}` in days) days[`${taskId}:${result.head}`] = { green, red };
      }
      this.pruneHistory(s);
    }).then(() => saved as StoredResult);
  }

  /** Merkt das Flag `behaviorChange` des Plans; je Aufgabe bleiben die jüngsten 10 */
  setPlanFlag(planId: string, taskId: string, behaviorChange: boolean): Promise<void> {
    return this.mutate((s) => {
      delete s.planFlags[planId];
      s.planFlags[planId] = { taskId, behaviorChange };
      const own = Object.entries(s.planFlags).filter(([, v]) => v.taskId === taskId);
      for (const [id] of own.slice(0, Math.max(0, own.length - MAX_PLAN_FLAGS_PER_TASK))) delete s.planFlags[id];
      // Rückfall für automatisch archivierte Aufgaben (ohne Ereignis): Gesamtgrenze, die ältesten fallen heraus
      const all = Object.keys(s.planFlags);
      for (const id of all.slice(0, Math.max(0, all.length - MAX_PLAN_FLAGS))) delete s.planFlags[id];
    });
  }

  /** Vergisst die Flags der Aufgabe (nach dem Merge) */
  async forgetPlanFlags(taskId: string): Promise<void> {
    if (!Object.values((await this.load()).planFlags).some((v) => v.taskId === taskId)) return;
    await this.mutate((s) => {
      for (const [id, v] of Object.entries(s.planFlags)) if (v.taskId === taskId) delete s.planFlags[id];
    });
  }

  markCommented(taskId: string, head: string): Promise<void> {
    return this.mutate((s) => {
      const r = s.results[taskId]?.[head];
      if (r) r.commented = true;
    });
  }

  /** Basis-Stand ergänzen (gleicher Commit ersetzt); höchstens 50, die ältesten fallen heraus */
  addBaseline(projectId: string, baseline: Baseline): Promise<void> {
    return this.mutate((s) => {
      const list = (s.baselines[projectId] ??= []).filter((b) => b.sha !== baseline.sha);
      list.push(baseline);
      s.baselines[projectId] = list.slice(-MAX_BASELINES);
    });
  }

  /** Der Auto-Merge wartet seit jetzt auf das Ergebnis des Kopfes (nur beim ersten Mal je Kopf) */
  markWaiting(taskId: string, head: string): Promise<void> {
    return this.mutate((s) => {
      if (s.waiting[taskId]?.head === head) return;
      s.waiting[taskId] = { head, since: this.deps.now().toISOString() };
    });
  }

  // ---- Intern ------------------------------------------------------------------

  private dayKey(daysAgo: number): string {
    return new Date(this.deps.now().getTime() - daysAgo * 86_400_000).toISOString().slice(0, 10);
  }

  private pruneHistory(s: QualityState): void {
    const from = this.dayKey(HISTORY_DAYS - 1);
    for (const days of Object.values(s.history)) for (const date of Object.keys(days)) if (date < from) delete days[date];
  }

  private load(): Promise<QualityState> {
    if (this.state) return Promise.resolve(this.state);
    this.loading ??= this.read().then((s) => (this.state = s));
    return this.loading;
  }

  private async read(): Promise<QualityState> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("quality.json konnte nicht gelesen werden; es gilt: nichts gemerkt", { message: msg(error) });
      return stateSchema.parse({});
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("quality.json ist beschädigt und wird ignoriert; es gilt: nichts gemerkt", { message: msg(error) });
      return stateSchema.parse({});
    }
  }

  private mutate(fn: (state: QualityState) => void): Promise<void> {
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
