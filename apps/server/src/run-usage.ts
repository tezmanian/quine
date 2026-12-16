import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { AgentEvent, Id, Logger } from "@quine/plugin-sdk";

/**
 * Kosten je Lauf (Entscheidung 0035, Baustein A): Der Server hält je Lauf die letzte Meldung des Agenten (`usage`-Ereignisse mit
 * Tokens, Kosten, Modellen) in `<dataDir>/run-usage.json`, weil das SDK am `Run` kein Feld dafür hat. Es zählt immer die letzte
 * Meldung, nichts wird addiert. Atomar geschrieben (temporäre Datei, dann `rename`), serialisiert über eine Warteschlange, nur der
 * Server schreibt. Eine kaputte Datei gilt als leer (mit Warnung).
 */

export const MAX_MODELS = 20;
export const MAX_MODEL_NAME = 100;

const amount = z.number().finite().min(0);

/** Ein Modell im Ereignis `usage` (strenge Grenzen: der Server lehnt Größeres ab) */
export const usageModelSchema = z
  .object({
    model: z.string().min(1).max(MAX_MODEL_NAME),
    input: amount.optional(),
    output: amount.optional(),
    cacheRead: amount.optional(),
    cacheWrite: amount.optional(),
    costUsd: amount.optional(),
  })
  .strict();
export type UsageModel = z.infer<typeof usageModelSchema>;
export const usageModelsSchema = z.array(usageModelSchema).max(MAX_MODELS);

/** Stufe eines Laufs: aus Rolle bzw. Art des Jobs */
export const USAGE_STAGES = ["plan", "plan-review", "build", "ci-fix", "conflict-fix", "review", "learner"] as const;
export type UsageStage = (typeof USAGE_STAGES)[number];

const entrySchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  stage: z.enum(USAGE_STAGES),
  at: z.string(),
  tokens: amount.optional(),
  costUsd: amount.optional(),
  models: usageModelsSchema.optional(),
});
export type RunUsageEntry = z.infer<typeof entrySchema>;
/** Eintrag mit Lauf-ID (Liste, Summen) */
export type RunUsageRecord = RunUsageEntry & { runId: Id };
const stateSchema = z.object({ runs: z.record(entrySchema).default({}) });
type State = z.infer<typeof stateSchema>;

/** Export je Aufgabe (Entscheidung 0024): die Einträge ihrer Läufe je Lauf-ID */
export const exportedRunUsageSchema = z.record(entrySchema);
export type ExportedRunUsage = z.infer<typeof exportedRunUsageSchema>;

/**
 * Stufe aus dem Job-Payload (reine Funktion): `plan` (auch Läufe mit Rückfragen, sie sind plan-Jobs), `plan-review`, `build` (mit
 * `fix.kind` = `ci` → `ci-fix`, `conflict` → `conflict-fix`, sonst `build`), `review`, `learner`. Unbekanntes: `build`.
 */
export function stageOf(payload: { phase: string; fix?: { kind?: string } | undefined }): UsageStage {
  switch (payload.phase) {
    case "plan":
      return "plan";
    case "plan-review":
      return "plan-review";
    case "review":
      return "review";
    case "learner":
    case "analyze":
    case "automation":
      return "learner";
    default:
      if (payload.fix?.kind === "ci") return "ci-fix";
      if (payload.fix?.kind === "conflict") return "conflict-fix";
      return "build";
  }
}

export interface RunUsageDeps {
  dataDir: string;
  log: Logger;
  now: () => Date;
}

export class RunUsage {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: RunUsageDeps) {
    this.file = join(deps.dataDir, "run-usage.json");
  }

  /**
   * Übernimmt die `usage`-Ereignisse eines Laufs: Felder, die ein Ereignis meldet, ersetzen die früheren (Tokens, Kosten, Modelle je
   * für sich); nichts wird addiert, Tokens ohne Kosten lassen eine frühere Kostenmeldung stehen. Ohne Zahlen im Ereignis (nur `limitHit`)
   * geschieht nichts.
   */
  async record(runId: Id, ctx: { taskId: Id; projectId: Id; stage: UsageStage }, events: readonly AgentEvent[]): Promise<void> {
    const reports = events.flatMap((e) => (e.type === "usage" && (e.tokens !== undefined || e.costUsd !== undefined || e.models !== undefined) ? [e] : []));
    if (reports.length === 0) return;
    await this.mutate((s) => {
      const entry: RunUsageEntry = s.runs[runId] ?? { taskId: ctx.taskId, projectId: ctx.projectId, stage: ctx.stage, at: "" };
      for (const r of reports) {
        if (r.tokens !== undefined) entry.tokens = r.tokens;
        if (r.costUsd !== undefined) entry.costUsd = r.costUsd;
        if (r.models !== undefined) entry.models = structuredClone(r.models);
      }
      entry.at = this.deps.now().toISOString();
      s.runs[runId] = entry;
    });
  }

  async get(runId: Id): Promise<RunUsageEntry | undefined> {
    await this.chain;
    const e = (await this.load()).runs[runId];
    return e === undefined ? undefined : structuredClone(e);
  }

  /** Alle Einträge, optional nur die gegebener Aufgaben bzw. eines Projekts. */
  async list(filter: { taskIds?: readonly Id[]; projectId?: Id } = {}): Promise<RunUsageRecord[]> {
    await this.chain;
    const ids = filter.taskIds === undefined ? undefined : new Set(filter.taskIds);
    return Object.entries((await this.load()).runs)
      .filter(([, e]) => (ids === undefined || ids.has(e.taskId)) && (filter.projectId === undefined || e.projectId === filter.projectId))
      .map(([runId, e]) => ({ runId, ...structuredClone(e) }));
  }

  /** Nur lesend (Export): die Einträge der gegebenen Aufgaben, je Aufgabe und Lauf-ID; Aufgaben ohne Einträge fehlen. */
  async exportState(taskIds: readonly Id[]): Promise<Record<Id, ExportedRunUsage>> {
    const out: Record<Id, ExportedRunUsage> = {};
    for (const r of await this.list({ taskIds })) {
      const { runId, ...entry } = r;
      (out[r.taskId] ??= {})[runId] = entry;
    }
    return out;
  }

  /** Schreibend (Import): ergänzt Einträge neu übernommener Aufgaben; Vorhandenes wird nie überschrieben. */
  async importState(entries: Record<Id, ExportedRunUsage>): Promise<void> {
    const flat = Object.values(entries).flatMap((runs) => Object.entries(runs));
    if (flat.length === 0) return;
    await this.mutate((s) => {
      for (const [runId, entry] of flat) s.runs[runId] ??= structuredClone(entry);
    });
  }

  /** Lauf-IDs mit Eintrag (Bereinigung, `RunStateFile`) */
  async runIds(): Promise<string[]> {
    await this.chain;
    return Object.keys((await this.load()).runs);
  }

  /** Entfernt die Einträge der Läufe in einem Schreiben (nur wenn etwas entfällt); Rückgabe: Anzahl. Unbekannte IDs zählen nicht. */
  async removeRuns(ids: ReadonlySet<string>): Promise<number> {
    let count = 0;
    await this.mutate(
      (s) => {
        count = 0;
        for (const id of ids) {
          if (s.runs[id] === undefined) continue;
          delete s.runs[id];
          count += 1;
        }
      },
      () => count > 0,
    );
    return count;
  }

  // ---- Datei -----------------------------------------------------------------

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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("run-usage.json konnte nicht gelesen werden; es gilt: leer", { message: errorText(error) });
      return { runs: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("run-usage.json ist beschädigt und wird ignoriert; es gilt: leer", { message: errorText(error) });
      return { runs: {} };
    }
  }

  private mutate(fn: (state: State) => void, changed: () => boolean = () => true): Promise<void> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      fn(next);
      if (!changed()) return;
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

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Summen (reine Funktionen; Beträge werden erst bei der Anzeige gerundet)
// ---------------------------------------------------------------------------

export interface UsagePart {
  runs: number;
  tokens: number;
  costUsd: number;
}
export interface UsageTotals extends UsagePart {
  /** mindestens ein Lauf hat Tokens, aber keine Kostenangabe: die Summe der Kosten ist unvollständig */
  incomplete: boolean;
  byStage: Partial<Record<UsageStage, UsagePart>>;
  byModel: Record<string, { tokens: number; costUsd: number }>;
}

/** Tokens eines Laufs: die gemeldete Summe, sonst die Summe über die Modelle */
export function tokensOf(e: Pick<RunUsageEntry, "tokens" | "models">): number {
  if (e.tokens !== undefined) return e.tokens;
  return (e.models ?? []).reduce((n, m) => n + (m.input ?? 0) + (m.output ?? 0) + (m.cacheRead ?? 0) + (m.cacheWrite ?? 0), 0);
}

const modelTokens = (m: UsageModel): number => (m.input ?? 0) + (m.output ?? 0) + (m.cacheRead ?? 0) + (m.cacheWrite ?? 0);

/** Summe über Läufe (einer Aufgabe, eines Tages …). Läufe ohne Kosten zählen bei den Tokens mit und machen die Summe unvollständig. */
export function summarize(runs: readonly Pick<RunUsageEntry, "stage" | "tokens" | "costUsd" | "models">[]): UsageTotals {
  const total: UsageTotals = { runs: 0, tokens: 0, costUsd: 0, incomplete: false, byStage: {}, byModel: Object.create(null) as UsageTotals["byModel"] };
  for (const r of runs) {
    const tokens = tokensOf(r);
    const cost = r.costUsd ?? 0;
    total.runs += 1;
    total.tokens += tokens;
    total.costUsd += cost;
    if (r.costUsd === undefined && tokens > 0) total.incomplete = true;
    const stage = (total.byStage[r.stage] ??= { runs: 0, tokens: 0, costUsd: 0 });
    stage.runs += 1;
    stage.tokens += tokens;
    stage.costUsd += cost;
    for (const m of r.models ?? []) {
      const own = (total.byModel[m.model] ??= { tokens: 0, costUsd: 0 });
      own.tokens += modelTokens(m);
      own.costUsd += m.costUsd ?? 0;
    }
  }
  return total;
}

export interface ProjectUsage {
  from?: string;
  to?: string;
  total: UsageTotals;
  byDay: Array<{ day: string } & UsagePart & { incomplete: boolean }>;
  byStage: Array<{ stage: UsageStage } & UsagePart & { incomplete: boolean }>;
  byModel: Array<{ model: string; tokens: number; costUsd: number }>;
  /** Die teuersten Aufgaben des Zeitraums (höchstens `TOP_TASKS`), absteigend nach Kosten */
  topTasks: Array<{ taskId: Id; runs: number; tokens: number; costUsd: number; incomplete: boolean }>;
}

export const TOP_TASKS = 5;
const dayOf = (at: string): string => at.slice(0, 10);

/** Übersicht eines Zeitraums (Tage `JJJJ-MM-TT`, UTC, beide Grenzen eingeschlossen) nach Tag, Stufe und Modell sowie Gesamtsumme. */
export function aggregate(runs: readonly RunUsageEntry[], range: { from?: string; to?: string } = {}): ProjectUsage {
  const inRange = runs.filter((r) => (range.from === undefined || dayOf(r.at) >= range.from) && (range.to === undefined || dayOf(r.at) <= range.to));
  const days = new Map<string, RunUsageEntry[]>();
  for (const r of inRange) days.set(dayOf(r.at), [...(days.get(dayOf(r.at)) ?? []), r]);
  const total = summarize(inRange);
  return {
    ...(range.from === undefined ? {} : { from: range.from }),
    ...(range.to === undefined ? {} : { to: range.to }),
    total,
    byDay: [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([day, rs]) => {
        const t = summarize(rs);
        return { day, runs: t.runs, tokens: t.tokens, costUsd: t.costUsd, incomplete: t.incomplete };
      }),
    byStage: USAGE_STAGES.flatMap((stage) => {
      const own = inRange.filter((r) => r.stage === stage);
      if (own.length === 0) return [];
      const t = summarize(own);
      return [{ stage, runs: t.runs, tokens: t.tokens, costUsd: t.costUsd, incomplete: t.incomplete }];
    }),
    byModel: Object.entries(total.byModel)
      .map(([model, v]) => ({ model, ...v }))
      .sort((a, b) => a.model.localeCompare(b.model)),
    topTasks: topTasksOf(inRange),
  };
}

function topTasksOf(runs: readonly RunUsageEntry[]): ProjectUsage["topTasks"] {
  const byTask = new Map<Id, RunUsageEntry[]>();
  for (const r of runs) byTask.set(r.taskId, [...(byTask.get(r.taskId) ?? []), r]);
  return [...byTask.entries()]
    .map(([taskId, rs]) => {
      const t = summarize(rs);
      return { taskId, runs: t.runs, tokens: t.tokens, costUsd: t.costUsd, incomplete: t.incomplete };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.tokens - a.tokens || a.taskId.localeCompare(b.taskId))
    .slice(0, TOP_TASKS);
}

// ---------------------------------------------------------------------------
// Zuordnung zu Rolle und Agent (0036 Baustein B): Läufe über `run-agent.json`
// ---------------------------------------------------------------------------

/** Was `run-agent.json` je Lauf für die Zuordnung hergibt (ohne Prompttext) */
export interface RunAgentRef {
  projectId?: string | undefined;
  role?: string | undefined;
  agentId?: string | undefined;
  hash?: string | undefined;
  /** Der Lauf lief mit einer Abweichung (anderer Agent, Modell oder Aufwand nur für diesen Lauf) */
  override?: object | undefined;
}
export type AttributedRun = RunUsageRecord & { role?: string; agentId?: string; hash?: string; overridden?: true };

/** Summe eines Teils: `costUsd` fehlt, wenn kein Lauf eine Kostenangabe hat (kein Raten) */
export interface AttributedPart {
  runs: number;
  tokens: number;
  costUsd?: number;
  incomplete: boolean;
}

/**
 * Ordnet Läufe über die Lauf-ID einem Eintrag aus `run-agent.json` zu. Nur Einträge mit gleicher `projectId` (und mit `agentId`
 * und `role`) zählen; alle anderen Läufe bleiben ohne Zuordnung (kein `agentId`).
 */
export function attribute(records: readonly RunUsageRecord[], runAgents: (runId: Id) => RunAgentRef | undefined): AttributedRun[] {
  return records.map((r) => {
    const ref = runAgents(r.runId);
    if (ref?.agentId === undefined || ref.role === undefined || ref.projectId !== r.projectId) return { ...r };
    return { ...r, role: ref.role, agentId: ref.agentId, ...(ref.hash === undefined ? {} : { hash: ref.hash }), ...(ref.override === undefined ? {} : { overridden: true as const }) };
  });
}

/** Summe über Läufe; `costUsd` nur, wenn mindestens ein Lauf eine Kostenangabe hat */
export function partOf(runs: readonly RunUsageEntry[]): AttributedPart {
  const t = summarize(runs);
  const hasCost = runs.some((r) => r.costUsd !== undefined);
  return { runs: t.runs, tokens: t.tokens, ...(hasCost ? { costUsd: t.costUsd } : {}), incomplete: t.incomplete };
}

const inDays = (runs: readonly AttributedRun[], range: { from?: string; to?: string }): AttributedRun[] =>
  runs.filter((r) => (range.from === undefined || dayOf(r.at) >= range.from) && (range.to === undefined || dayOf(r.at) <= range.to));

export interface AgentUsage extends AttributedPart {
  agentId: string;
  role: string;
  /** je Stand des Agenten (Hash der wirksamen Felder); Läufe ohne Hash fehlen hier */
  byHash: Record<string, { runs: number; tokens: number; costUsd?: number }>;
  /** Zahl der Läufe mit Abweichung (anderer Agent, Modell oder Aufwand nur für diesen Lauf); fehlt, wenn es keinen gibt */
  overridden?: number;
}
const overriddenOf = (runs: readonly AttributedRun[]): { overridden?: number } => {
  const n = runs.filter((r) => r.overridden === true).length;
  return n > 0 ? { overridden: n } : {};
};

/** Je Agent (Tage `JJJJ-MM-TT`, UTC, beide Grenzen eingeschlossen); Läufe ohne Zuordnung stehen in `unassigned` */
export function aggregateByAgent(runs: readonly AttributedRun[], range: { from?: string; to?: string } = {}): { byAgent: AgentUsage[]; unassigned?: AttributedPart } {
  const groups = new Map<string, AttributedRun[]>();
  const rest: AttributedRun[] = [];
  for (const r of inDays(runs, range)) {
    if (r.agentId === undefined || r.role === undefined) {
      rest.push(r);
      continue;
    }
    const key = `${r.role}\u0000${r.agentId}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  const byAgent = [...groups.values()]
    .map((rs) => {
      const first = rs[0] as AttributedRun;
      const hashes = new Map<string, AttributedRun[]>();
      for (const r of rs) if (r.hash !== undefined) hashes.set(r.hash, [...(hashes.get(r.hash) ?? []), r]);
      const byHash: AgentUsage["byHash"] = {};
      for (const [h, hs] of hashes) {
        const { incomplete: _incomplete, ...p } = partOf(hs);
        byHash[h] = p;
      }
      return { agentId: first.agentId as string, role: first.role as string, ...partOf(rs), byHash, ...overriddenOf(rs) };
    })
    .sort((a, b) => a.role.localeCompare(b.role) || a.agentId.localeCompare(b.agentId));
  return { byAgent, ...(rest.length > 0 ? { unassigned: partOf(rest) } : {}) };
}

/** Je Rolle; Läufe ohne Zuordnung zählen nicht mit (siehe `aggregateByAgent().unassigned`) */
export function aggregateByRole(runs: readonly AttributedRun[], range: { from?: string; to?: string } = {}): Array<{ role: string; overridden?: number } & AttributedPart> {
  const groups = new Map<string, AttributedRun[]>();
  for (const r of inDays(runs, range)) if (r.role !== undefined && r.agentId !== undefined) groups.set(r.role, [...(groups.get(r.role) ?? []), r]);
  return [...groups.entries()].map(([role, rs]) => ({ role, ...partOf(rs), ...overriddenOf(rs) })).sort((a, b) => a.role.localeCompare(b.role));
}

export const USAGE_WINDOW_DAYS = 30;

/** Erster Tag (UTC) des Fensters der letzten `days` Tage einschließlich heute */
export function windowStart(now: Date, days = USAGE_WINDOW_DAYS): string {
  return new Date(now.getTime() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
}

/** Sortierte, eindeutige Modellnamen eines Eintrags (leer ohne Modellangabe) */
export function modelNames(entry: Pick<RunUsageEntry, "models">): string[] {
  return [...new Set((entry.models ?? []).map((m) => m.model))].sort((a, b) => a.localeCompare(b));
}

/**
 * Modell des jüngsten Laufs mit Modellangabe im Fenster (Tage `JJJJ-MM-TT`, UTC); bei mehreren Modellen im Lauf das mit den meisten
 * Tokens (bei Gleichstand der Name alphabetisch). `at` ist der Zeitpunkt dieses Laufs. Ohne passenden Lauf: `undefined`.
 */
export function lastModelOf(runs: readonly Pick<RunUsageEntry, "at" | "models">[], range: { from?: string; to?: string } = {}): { model: string; at: string } | undefined {
  let best: { model: string; at: string } | undefined;
  for (const r of runs) {
    if ((range.from !== undefined && dayOf(r.at) < range.from) || (range.to !== undefined && dayOf(r.at) > range.to)) continue;
    const models = r.models ?? [];
    if (models.length === 0 || (best !== undefined && r.at <= best.at)) continue;
    const top = [...models].sort((a, b) => modelTokens(b) - modelTokens(a) || a.model.localeCompare(b.model))[0] as UsageModel;
    best = { model: top.model, at: r.at };
  }
  return best;
}
