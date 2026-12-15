import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Project } from "@quine/plugin-sdk";
import { uuidv7 } from "./ids.js";
import type { PlanReviews } from "./plan-review.js";
import type { Clarifications } from "./clarifications.js";
import type { UnitOfWork } from "./unit.js";
import type { TaskWorkflow } from "./workflow.js";

/**
 * Mehrere Planer als Varianten (Entscheidung 0036, Abschnitt 4, Baustein C). Sind in einem Projekt mindestens zwei Planer-Agenten
 * aktiv, schreibt jeder Planer einen eigenen Plan (Variante), nacheinander (der Scheduler vergibt je Aufgabe einen Lauf). Sind alle
 * Varianten da, bewerten die Prüfer jede einzelne (`PlanReviews.beginVariants`), die beste geht zur Freigabe, die übrigen bleiben als
 * Varianten sichtbar. Ohne Prüfer geht Variante 1 zur Freigabe. Mit genau einem aktiven Planer ändert sich nichts.
 *
 * Zustand je Aufgabe in `<dataDir>/plan-variants.json` (atomar geschrieben; nur der Server schreibt; nicht im Export): die Runde mit der
 * Liste der Planer, `queued`/`running` (Merker: erst der Merker, dann die Aktion) und die gesammelten Varianten. Fragt ein Planer zurück,
 * beginnt nach der Antwort eine neue Runde (`restart`): bereits geschriebene Varianten werden verworfen. Eine Runde ist fertig, wenn weder
 * `queued` noch `running` Planer enthalten; `finishIfComplete` ist idempotent und wird nach einem Neustart aus `recover()` nachgeholt.
 */

/** Plan-Felder einer Variante (wie das Ergebnis eines plan-Jobs) */
export const variantPlanSchema = z.object({
  summary: z.string(),
  steps: z.array(z.string()).default([]),
  files: z.array(z.string()).default([]),
  tests: z.array(z.string()).default([]),
  risks: z.array(z.string()).default([]),
  evidenceIds: z.array(z.string()).default([]),
});
export type VariantPlan = z.infer<typeof variantPlanSchema>;

const plannerSchema = z.object({ number: z.number().int().min(1), agent: z.string(), name: z.string(), focus: z.string().default("") });
export type PlannerInfo = z.infer<typeof plannerSchema>;

const variantSchema = z.object({
  variantId: z.string(),
  number: z.number().int().min(1),
  agent: z.string(),
  name: z.string(),
  focus: z.string().default(""),
  runId: z.string().optional(),
  plan: variantPlanSchema,
  /** Ticket-Typ-Vorschlag dieses Planers (gehört nicht zum Plan; der erste Vorschlag gewinnt) */
  kind: z.string().optional(),
  kindReason: z.string().optional(),
});
/** Eine gesammelte Variante: `variantId` wird bei der Freigabe zur Plan-ID */
export type VariantRecord = z.infer<typeof variantSchema>;

const taskStateSchema = z.object({
  round: z.number().int().min(1),
  status: z.enum(["collecting", "complete"]),
  planners: z.array(plannerSchema).default([]),
  queued: z.array(z.number().int()).default([]),
  running: z.array(z.number().int()).default([]),
  failed: z.array(z.number().int()).default([]),
  variants: z.array(variantSchema).default([]),
});
type TaskState = z.infer<typeof taskStateSchema>;
const stateSchema = z.object({ tasks: z.record(taskStateSchema).default({}) });
type State = z.infer<typeof stateSchema>;

/** Was der Scheduler und der Claim eines plan-Jobs von einem Planer wissen: Nummer (ab 1), Zahl der Planer, Runde */
export interface PlannerJob {
  number: number;
  of: number;
  round: number;
}

/** Sicht für Web-UI und Wartegrund (nur Zähler, nie der Planinhalt) */
export interface PlanVariantsView {
  round: number;
  status: TaskState["status"];
  of: number;
  /** Nummer des Planers, der gerade plant bzw. als Nächster dran ist; fehlt, wenn die Runde fertig ist */
  current?: number;
  collected: number;
  failed: number;
}

// ---------------------------------------------------------------------------
// Rangfolge (rein)
// ---------------------------------------------------------------------------

export interface RankInput {
  id: string;
  /** Reihenfolge der Planer (kleiner = früher) */
  order: number;
  /** Haben alle Prüfer bestanden? */
  passed: boolean;
  /** Punkte je Prüfer; `undefined` = fehlende Bewertung (zählt 0) */
  scores: readonly (number | undefined)[];
}

export interface Ranked {
  id: string;
  rank: number;
  /** Durchschnitt der Punkte (fehlende Bewertung = 0); 0 ohne Prüfer */
  score: number;
  passed: boolean;
}

/** Durchschnitt der Punkte, fehlende Bewertungen zählen 0; ohne Prüfer 0 */
export const averageScore = (scores: readonly (number | undefined)[]): number => (scores.length === 0 ? 0 : scores.reduce<number>((sum, s) => sum + (s ?? 0), 0) / scores.length);

/**
 * Rangfolge der Varianten: erst die, die alle Prüfer bestehen, dann der höhere Durchschnitt der Punkte (fehlende Bewertung = 0), dann die
 * Reihenfolge der Planer. Ohne Prüfer (`scores` leer, `passed` false) entscheidet allein die Reihenfolge. Ränge ab 1.
 */
export function rankVariants(items: readonly RankInput[]): Ranked[] {
  const rated = items.map((i) => ({ id: i.id, order: i.order, passed: i.passed, score: averageScore(i.scores) }));
  rated.sort((a, b) => Number(b.passed) - Number(a.passed) || b.score - a.score || a.order - b.order);
  return rated.map((r, i) => ({ id: r.id, rank: i + 1, score: Math.round(r.score * 10) / 10, passed: r.passed }));
}

/** Die beste Variante (Rang 1) oder `undefined` ohne Varianten */
export const bestVariant = (items: readonly RankInput[]): string | undefined => rankVariants(items)[0]?.id;

// ---------------------------------------------------------------------------
// Dienst
// ---------------------------------------------------------------------------

export interface PlanVariantsDeps {
  uow: UnitOfWork;
  workflow: TaskWorkflow;
  /** Planung mit Prüfern: Zahl der Prüfer und Übergabe der Varianten */
  reviews: Pick<PlanReviews, "critics" | "beginVariants" | "recordUnreviewed">;
  /** Klärung: `planCreated` erst beim Abschluss der Runde; ohne: nichts */
  clarifications?: Pick<Clarifications, "planCreated">;
  /** Aktive Agenten der Rolle `planner` des Projekts in der Reihenfolge der Jobs (1..n) */
  planners: (projectId: Id) => readonly { id: string; name: string; focus: string }[];
  /** Merkt `behaviorChange` der Variante unter ihrer künftigen Plan-ID (Scorecard); ohne: nichts */
  recordPlanFlag?: (taskId: Id, planId: Id, behaviorChange: boolean) => Promise<void>;
  /** Merkt die Kennzeichnung „Prüfaufgabe“ (`outcome: "check"`) der Variante unter ihrer künftigen Plan-ID; ohne: nichts */
  recordPlanOutcome?: (taskId: Id, planId: Id, outcome: "check") => Promise<void>;
  dataDir: string;
  now: () => Date;
  log: Logger;
}

const firstLine = (text: string): string => (text.split(/\r?\n/, 1)[0] ?? "").slice(0, 300);
const message = (error: unknown): string => firstLine(error instanceof Error ? error.message : String(error));

export class PlanVariants {
  private state: State | undefined;
  private loading: Promise<State> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly finishing = new Set<Id>();
  private readonly file: string;

  constructor(private readonly deps: PlanVariantsDeps) {
    this.file = join(deps.dataDir, "plan-variants.json");
  }

  /** Aktive Planer des Projekts (Nummer ab 1); weniger als zwei = Funktion aus */
  planners(projectId: Id): PlannerInfo[] {
    return this.deps.planners(projectId).map((a, i) => ({ number: i + 1, agent: a.id, name: a.name, focus: a.focus }));
  }

  private async own(taskId: Id): Promise<TaskState | undefined> {
    await this.chain;
    return (await this.load()).tasks[taskId];
  }

  /** Erster Ticket-Typ-Vorschlag der gesammelten Varianten (nach Planer-Nummer), sonst leer */
  async firstKind(taskId: Id): Promise<{ kind?: string; kindReason?: string }> {
    const v = (await this.own(taskId))?.variants.find((x) => x.kind !== undefined);
    return v?.kind === undefined ? {} : { kind: v.kind, ...(v.kindReason === undefined ? {} : { kindReason: v.kindReason }) };
  }

  /** Gilt für plan-Jobs der Aufgabe der Variantenmodus? (mindestens zwei Planer oder eine laufende Runde) */
  async isCollecting(taskId: Id, projectId: Id): Promise<boolean> {
    const own = await this.own(taskId);
    return own?.status === "collecting" || this.planners(projectId).length >= 2;
  }

  /** Der nächste Planer, für den noch ein Job zu vergeben ist (nur wenn nicht gerade einer läuft: nacheinander). */
  async pendingPlanner(taskId: Id, projectId: Id): Promise<PlannerJob | undefined> {
    const own = await this.own(taskId);
    if (own?.status === "collecting") {
      const number = own.queued[0];
      return number !== undefined && own.running.length === 0 ? { number, of: own.planners.length, round: own.round } : undefined;
    }
    const planners = this.planners(projectId);
    return planners.length >= 2 ? { number: 1, of: planners.length, round: (own?.round ?? 0) + 1 } : undefined;
  }

  /** Gehört der plan-Job (Nummer, Runde) noch zur laufenden bzw. zur nächsten Runde? */
  async isCurrent(taskId: Id, p: { number: number; round: number }): Promise<boolean> {
    const own = await this.own(taskId);
    if (own?.status === "collecting") return own.round === p.round && (own.queued.includes(p.number) || own.running.includes(p.number));
    return p.round === (own?.round ?? 0) + 1;
  }

  /** Ein plan-Job ist vergeben (Merker; die erste Vergabe legt die Runde an). Idempotent. */
  async claimed(taskId: Id, projectId: Id, p: { number: number; round: number }): Promise<void> {
    await this.mutate((s) => {
      let t = s.tasks[taskId];
      if (t?.status !== "collecting") {
        if (p.round !== (t?.round ?? 0) + 1) return false;
        const planners = this.planners(projectId);
        if (p.number > planners.length) return false;
        t = s.tasks[taskId] = { round: p.round, status: "collecting", planners, queued: planners.map((x) => x.number), running: [], failed: [], variants: [] };
      }
      if (t.round !== p.round || !t.queued.includes(p.number)) return false;
      t.queued = t.queued.filter((n) => n !== p.number);
      t.running.push(p.number);
      return true;
    });
  }

  /** Planer `number` der Runde (für den Claim: Name und Schwerpunkt der Runde) */
  async plannerOf(taskId: Id, number: number): Promise<PlannerInfo | undefined> {
    return (await this.own(taskId))?.planners.find((p) => p.number === number);
  }

  /**
   * Der Plan eines Planers (gültig, vom Server geprüft) wird als Variante gespeichert. Idempotent je Planer (eine Wiederholung nach einem
   * zurückgenommenen Abschluss überschreibt nichts). Gibt `true` zurück, wenn die Runde damit vollständig ist.
   */
  async complete(input: { taskId: Id; round: number; number: number; runId: Id; plan: VariantPlan; kind?: string; kindReason?: string; behaviorChange?: boolean; outcome?: "check" }): Promise<boolean> {
    let flagged: Id | undefined;
    let created: Id | undefined;
    return this.mutate((s) => {
      const t = s.tasks[input.taskId];
      if (t?.status !== "collecting" || t.round !== input.round) return false;
      const planner = t.planners.find((p) => p.number === input.number);
      if (!planner) return false;
      t.queued = t.queued.filter((n) => n !== input.number);
      t.running = t.running.filter((n) => n !== input.number);
      if (!t.variants.some((v) => v.number === input.number)) {
        const variantId = uuidv7(this.deps.now().getTime());
        if (input.behaviorChange !== undefined) flagged = variantId;
        created = variantId;
        t.variants.push({ variantId, number: input.number, agent: planner.agent, name: planner.name, focus: planner.focus, runId: input.runId, plan: input.plan, ...(input.kind === undefined ? {} : { kind: input.kind }), ...(input.kindReason === undefined ? {} : { kindReason: input.kindReason }) });
        t.variants.sort((a, b) => a.number - b.number);
      }
      return true;
    }).then(async () => {
      if (flagged !== undefined && input.behaviorChange !== undefined) await this.deps.recordPlanFlag?.(input.taskId, flagged, input.behaviorChange).catch((error: unknown) => this.deps.log.warn("Planer-Varianten: Flag behaviorChange konnte nicht gespeichert werden", { taskId: input.taskId, message: message(error) }));
      if (created !== undefined && input.outcome === "check") await this.deps.recordPlanOutcome?.(input.taskId, created, "check").catch((error: unknown) => this.deps.log.warn("Planer-Varianten: Kennzeichnung „Prüfaufgabe“ konnte nicht gespeichert werden", { taskId: input.taskId, message: message(error) }));
      const t = await this.own(input.taskId);
      return t?.status === "collecting" && t.round === input.round && t.queued.length === 0 && t.running.length === 0;
    });
  }

  /** Der Planer-Lauf ist endgültig gescheitert: zählt als fehlende Variante. Gibt `true` zurück, wenn die Runde damit vollständig ist. */
  async planFailed(input: { taskId: Id; round: number; number: number }): Promise<boolean> {
    const changed = await this.mutate((s) => {
      const t = s.tasks[input.taskId];
      // Hat der Planer schon eine Variante geliefert (Abschluss nach dem Absturz), zählt der Fehlschlag nicht
      if (t?.status !== "collecting" || t.round !== input.round || t.variants.some((v) => v.number === input.number)) return false;
      t.queued = t.queued.filter((n) => n !== input.number);
      t.running = t.running.filter((n) => n !== input.number);
      if (!t.failed.includes(input.number)) t.failed.push(input.number);
      return true;
    });
    if (!changed) return false;
    const t = await this.own(input.taskId);
    return t?.status === "collecting" && t.round === input.round && t.queued.length === 0 && t.running.length === 0;
  }

  /**
   * Ein Planer hat zurückgefragt: Die Variantenrunde wird verworfen, nach der Antwort planen alle Planer neu (neue Runde, alle in
   * `queued`). Wirkt nur, wenn die Runde dieses Planers läuft.
   */
  async restart(taskId: Id, projectId: Id, round: number): Promise<void> {
    await this.mutate((s) => {
      const t = s.tasks[taskId];
      if (t?.status !== "collecting" || t.round !== round) return false;
      const planners = this.planners(projectId);
      s.tasks[taskId] = { round: round + 1, status: "collecting", planners, queued: planners.map((p) => p.number), running: [], failed: [], variants: [] };
      return true;
    });
  }

  /** Sicht für die Anzeige; `undefined` ohne Zustand */
  async view(taskId: Id): Promise<PlanVariantsView | undefined> {
    const t = await this.own(taskId);
    if (!t) return undefined;
    const current = t.running[0] ?? t.queued[0];
    return { round: t.round, status: t.status, of: t.planners.length, ...(t.status === "collecting" && current !== undefined ? { current } : {}), collected: t.variants.length, failed: t.failed.length };
  }

  /** Die Aufgabe wurde abgebrochen o. Ä.: Zustand vergessen. */
  async drop(taskId: Id): Promise<void> {
    if (!(await this.load()).tasks[taskId]) return;
    await this.mutate((s) => {
      delete s.tasks[taskId];
    });
  }

  /** Nach einem Neustart: vollständige, aber nicht abgeschlossene Runden nachholen. */
  async recover(): Promise<void> {
    for (const [taskId, t] of Object.entries((await this.load()).tasks)) {
      if (t.status === "collecting" && t.queued.length === 0 && t.running.length === 0) await this.finishIfComplete(taskId).catch((error: unknown) => this.deps.log.warn("Planer-Varianten: Abschluss nach dem Neustart fehlgeschlagen", { taskId, message: message(error) }));
    }
  }

  /**
   * Ist die Runde vollständig, geht es weiter: mit Prüfern bewerten sie die Varianten, ohne Prüfer geht Variante 1 zur Freigabe. Ohne
   * Variante gilt der Planungsfehler wie bisher (`step-failed`). Erst die Aktion (eine Transaktion), dann der Merker `complete`.
   */
  async finishIfComplete(taskId: Id): Promise<void> {
    if (this.finishing.has(taskId)) return;
    this.finishing.add(taskId);
    try {
      await this.finish(taskId);
    } finally {
      this.finishing.delete(taskId);
    }
  }

  private async finish(taskId: Id): Promise<void> {
    const t = await this.own(taskId);
    if (t?.status !== "collecting" || t.queued.length > 0 || t.running.length > 0) return;
    const read = this.deps.uow.read;
    const task = await read.tasks.get(taskId);
    if (!task || task.status !== "planning") return;
    const project = await read.projects.get(task.projectId);
    if (!project) return;
    const variants = [...t.variants].sort((a, b) => a.number - b.number);
    const critics = this.deps.reviews.critics(project.id);
    await this.deps.uow.run(async (tx, out) => {
      const current = await tx.tasks.get(taskId);
      if (!current || current.status !== "planning") return;
      if (variants.length === 0) {
        await this.deps.workflow.tryApply(tx, taskId, "step-failed", out, "Kein Planer hat einen Plan geliefert");
        return;
      }
      if (critics > 0) {
        await this.deps.reviews.beginVariants(taskId, variants, project as Pick<Project, "id">, t.round);
        return;
      }
      // Ohne Prüfer: Variante 1 geht zur Freigabe wie ein einzelner Plan (Autopilot gibt wie bisher selbst frei), die übrigen bleiben Varianten.
      const first = variants[0];
      if (!first) return;
      const created = await tx.plans.insert({ id: first.variantId, taskId, ...first.plan, author: { agent: first.agent } });
      await this.deps.reviews.recordUnreviewed(taskId, created.id, variants, t.round);
      out.push({ type: "plan.ready", plan: created });
      const moved = await this.deps.workflow.apply(tx, taskId, "plan-ready", out);
      if (moved.status === "queued") {
        await tx.plans.update(created.id, { approval: { by: "autopilot", at: this.deps.now().toISOString(), decision: "approved", comment: "automatisch (Autopilot)" } });
      }
    });
    await this.deps.clarifications?.planCreated(taskId);
    await this.mutate((s) => {
      const own = s.tasks[taskId];
      if (!own || own.round !== t.round || own.status !== "collecting") return false;
      own.status = "complete";
      return true;
    });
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
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("plan-variants.json konnte nicht gelesen werden; es gilt: keine Varianten", { message: message(error) });
      return { tasks: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("plan-variants.json ist beschädigt und wird ignoriert; es gilt: keine Varianten", { message: message(error) });
      return { tasks: {} };
    }
  }

  /** Ändert eine Kopie des Zustands, schreibt sie atomar und übernimmt sie erst dann. `fn` kann `false` liefern: dann wird nichts geschrieben. */
  private mutate(fn: (state: State) => boolean | void): Promise<boolean> {
    const run = this.chain.then(async () => {
      const next = structuredClone(await this.load());
      const result = fn(next);
      if (result === false) return false;
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
      this.state = next;
      return true;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}
