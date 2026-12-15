import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Id, Logger } from "@quine/plugin-sdk";

/**
 * Kennzeichnung „Prüfaufgabe“ je Plan (`outcome: "check"`): Der Planer meldet sie mit dem Plan. Das SDK-Interface `Plan` kennt das Feld
 * nicht (und bleibt unverändert), daher liegt sie wie `behaviorChange` und `split` in einem Nebenspeicher des Servers, je Plan-ID.
 * Fehlt die Datei oder der Eintrag, gilt der Plan als normaler Plan („keine Dateien geändert“ bleibt ein Fehlschlag): fail closed.
 */

export type PlanOutcome = "check";

/** Je Aufgabe bleiben die jüngsten Einträge (Pläne werden überarbeitet; ältere braucht niemand mehr) */
const PER_TASK = 10;

interface State {
  plans: Record<Id, { taskId: Id; outcome: PlanOutcome }>;
}

export interface PlanOutcomesDeps {
  dataDir: string;
  log: Pick<Logger, "warn">;
}

export class PlanOutcomes {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: PlanOutcomesDeps) {}

  private file(): string {
    return join(this.deps.dataDir, "plan-outcomes.json");
  }

  private async load(): Promise<State> {
    if (this.state) return this.state;
    const plans: State["plans"] = {};
    try {
      const raw = JSON.parse(await readFile(this.file(), "utf8")) as { plans?: Record<string, { taskId?: unknown; outcome?: unknown }> };
      for (const [planId, e] of Object.entries(raw.plans ?? {})) {
        if (typeof e?.taskId === "string" && e.outcome === "check") plans[planId] = { taskId: e.taskId, outcome: "check" };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("plan-outcomes.json unlesbar: wird als leer behandelt", { message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
    }
    this.state = { plans };
    return this.state;
  }

  private save(): Promise<void> {
    const run = async (): Promise<void> => {
      const file = this.file();
      await mkdir(dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      await writeFile(tmp, JSON.stringify(this.state ?? { plans: {} }), "utf8");
      await rename(tmp, file);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** Merkt die Kennzeichnung des Plans; Fehler beim Schreiben werden nur gewarnt (dann gilt der Plan als normaler Plan) */
  async record(taskId: Id, planId: Id, outcome: PlanOutcome | undefined): Promise<void> {
    if (outcome !== "check") return;
    try {
      const s = await this.load();
      s.plans[planId] = { taskId, outcome };
      const own = Object.entries(s.plans).filter(([, e]) => e.taskId === taskId);
      for (const [id] of own.slice(0, Math.max(0, own.length - PER_TASK))) delete s.plans[id];
      await this.save();
    } catch (error) {
      this.deps.log.warn("Kennzeichnung „Prüfaufgabe“ konnte nicht gespeichert werden", { taskId, message: error instanceof Error ? error.message.slice(0, 200) : "Fehler" });
    }
  }

  /** Ist der Plan dieser Aufgabe als Prüfaufgabe gekennzeichnet? */
  async isCheck(taskId: Id, planId: Id): Promise<boolean> {
    const e = (await this.load()).plans[planId];
    return e !== undefined && e.taskId === taskId;
  }
}
