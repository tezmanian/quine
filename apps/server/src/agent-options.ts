import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Run } from "@quine/plugin-sdk";
import { AGENT_MODEL_PATTERN } from "./settings.js";

/**
 * Modell und Aufwand je Rolle (`agent.model.<rolle>`, `agent.effort.<rolle>`). Die Rolle folgt der Phase des Laufs wie die Prompts des
 * Workers (`apps/worker/src/job.ts`): plan → planner, plan-review → plan-critic, review → reviewer, alles andere (build, CI-Reparatur,
 * Konflikte, Nachbesserung) → implementer.
 */
export type AgentRole = "planner" | "plan-critic" | "implementer" | "reviewer";
export const AGENT_ROLES: readonly AgentRole[] = ["planner", "plan-critic", "implementer", "reviewer"];
export const EFFORTS = ["low", "medium", "high"] as const;

export function roleForPhase(phase: Run["phase"]): AgentRole {
  return phase === "plan" ? "planner" : phase === "plan-review" ? "plan-critic" : phase === "review" ? "reviewer" : "implementer";
}

/** Wirksame Werte für einen Lauf; ein leerer Wert fehlt (Standard des Agents bzw. Umgebung des Workers) */
export interface AgentOptions {
  model?: string;
  effort?: (typeof EFFORTS)[number];
}

/** Baut `AgentOptions` aus Rohwerten; leere oder ungültige Werte entfallen. */
export function toAgentOptions(model: string | undefined, effort: string | undefined): AgentOptions {
  return {
    ...(model !== undefined && model !== "" && AGENT_MODEL_PATTERN.test(model) ? { model } : {}),
    ...(effort !== undefined && (EFFORTS as readonly string[]).includes(effort) ? { effort: effort as AgentOptions["effort"] } : {}),
  };
}

const entrySchema = z.object({ model: z.string().optional(), effort: z.enum(EFFORTS).optional() });
const stateSchema = z.object({ version: z.literal(1).default(1), runs: z.record(entrySchema).default({}) });
type State = z.infer<typeof stateSchema>;

/**
 * Merkt je Lauf, mit welchem Modell und Aufwand der Server ihn vergeben hat, damit die Laufkarte sie später zeigt. `Run` im SDK
 * bleibt unverändert; die Angabe steht nur beim Server in `<dataDir>/run-agent.json` (Version 1, `{ [runId]: { model?, effort? } }`),
 * atomar geschrieben. Eine kaputte Datei gilt als leer (mit Warnung). Läufe ohne Eintrag zeigen nichts.
 */
export class RunAgentStore {
  private state: State | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;

  constructor(private readonly deps: { dataDir: string; log: Logger }) {
    this.file = join(deps.dataDir, "run-agent.json");
  }

  async load(): Promise<void> {
    this.state = await this.read();
  }

  get(runId: Id): AgentOptions {
    const entry = this.state?.runs[runId];
    return entry ? { ...entry } : {};
  }

  /** Merkt die Werte des Laufs (überschreibt: eine Fortsetzung nach Pause kann andere Werte haben). Leer: Eintrag entfällt. */
  async set(runId: Id, options: AgentOptions): Promise<void> {
    const empty = options.model === undefined && options.effort === undefined;
    await this.mutate((s) => {
      const before = JSON.stringify(s.runs[runId] ?? null);
      if (empty) delete s.runs[runId];
      else s.runs[runId] = { ...options };
      return JSON.stringify(s.runs[runId] ?? null) !== before;
    });
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("run-agent.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, runs: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("run-agent.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 1, runs: {} };
    }
  }

  private mutate(fn: (state: State) => boolean): Promise<void> {
    const run = this.chain.then(async () => {
      this.state ??= await this.read();
      const next = structuredClone(this.state);
      if (!fn(next)) return;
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
