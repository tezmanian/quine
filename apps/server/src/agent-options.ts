import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Id, Logger, Run } from "@quine/plugin-sdk";
import { AGENT_ROLE_IDS, type AgentRoleId } from "./agents.js";
import { AGENT_MODEL_PATTERN } from "./settings.js";

/**
 * Modell und Aufwand je Rolle (`agent.model.<rolle>`, `agent.effort.<rolle>`). Die Rolle folgt der Phase des Laufs wie die Prompts des
 * Workers (`apps/worker/src/job.ts`): plan → planner, plan-review → plan-critic, review → reviewer, alles andere (build, CI-Reparatur,
 * Konflikte, Nachbesserung) → implementer.
 */
export type AgentRole = "planner" | "plan-critic" | "implementer" | "reviewer";
export const AGENT_ROLES: readonly AgentRole[] = ["planner", "plan-critic", "implementer", "reviewer"];
export const EFFORTS = ["low", "medium", "high"] as const;

/**
 * Rolle (alle acht, Entscheidung 0036) zu Phase und Art des Jobs. CI-Reparatur und Konfliktlösung laufen in der Phase `build`;
 * die Art (`fix.kind`) unterscheidet sie, der Lernlauf hat die Phase `learner`, Rückfragen kommen in der Phase `plan` mit `answerer`.
 */
export type RoleKind = "ci" | "conflict" | "learner" | "answerer";
export function roleForPhase(phase: Run["phase"] | "learner", kind?: RoleKind): AgentRoleId {
  if (phase === "learner" || kind === "learner") return "learner";
  if (kind === "answerer") return "answerer";
  if (phase === "build" && kind === "ci") return "ci-fixer";
  if (phase === "build" && kind === "conflict") return "conflict-resolver";
  return phase === "plan" ? "planner" : phase === "plan-review" ? "plan-critic" : phase === "review" ? "reviewer" : "implementer";
}

/** Rolle der alten Einstellungen `agent.*`/`prompts.*`/`skills.*` (nur vier Rollen): die übrigen fallen auf den Developer zurück */
export function legacyRoleOf(role: AgentRoleId): AgentRole | undefined {
  return (AGENT_ROLES as readonly string[]).includes(role) ? (role as AgentRole) : role === "ci-fixer" || role === "conflict-resolver" ? "implementer" : undefined;
}

/**
 * Wirksame Werte für einen Lauf; ein leerer Wert fehlt (Standard des Agents bzw. Umgebung des Workers). Dazu die Beschreibung des
 * Agenten (Entscheidung 0036 A): Kennung, Rolle, Hash der Konfiguration und für den Worker Name, Plugin, Schwerpunkt, Zusatz-Prompt, Skills.
 */
export interface AgentOptions {
  model?: string;
  effort?: (typeof EFFORTS)[number];
  agentId?: string;
  role?: AgentRoleId;
  name?: string;
  plugin?: string;
  focus?: string;
  prompt?: string;
  skills?: string;
  invokeSkills?: boolean;
  /** Subagents (Entscheidung 0036 E): `off` bei fehlender Fähigkeit des Plugins; `maxSubagents` 1–8 */
  subagents?: "off" | "on";
  maxSubagents?: number;
  hash?: string;
  /** Kennungen der zugeordneten MCP-Server (Entscheidung 0037); der Server gibt Namen und Hosts im claim, Werte nur über `/worker/jobs/:id/mcp` */
  mcpServers?: string[];
  /** Skills der Sammlung, die der Agent nennt (Stand und Hash zum Zeitpunkt des Claims; `forced`: `quine:` erzwungen, sonst Repo vor Sammlung) */
  collection?: { name: string; stand: string; hash: string; forced?: true }[];
}

/** Was `run-agent.json` und die Läufe-API von einem Lauf zeigen: ohne Prompttext */
export interface RunAgentEntry {
  model?: string;
  effort?: (typeof EFFORTS)[number];
  projectId?: string;
  role?: AgentRoleId;
  agentId?: string;
  hash?: string;
  /** Abweichung nur für diesen Lauf (Wiederholen/Nachbessern mit anderem Agenten, Modell oder Aufwand); `from` = Standard, der sonst gegolten hätte */
  override?: RunAgentOverride;
  /** Skills der Sammlung, die der Lauf braucht (Version 3) */
  skills?: { name: string; stand: string }[];
}
export interface RunAgentOverride {
  agentId?: string;
  model?: string;
  effort?: (typeof EFFORTS)[number];
  from: { agentId?: string; model?: string; effort?: (typeof EFFORTS)[number] };
}
export const toRunAgentEntry = (options: AgentOptions, projectId?: string, override?: RunAgentOverride): RunAgentEntry => ({
  ...(options.model === undefined ? {} : { model: options.model }),
  ...(options.effort === undefined ? {} : { effort: options.effort }),
  ...(projectId === undefined || options.agentId === undefined ? {} : { projectId }),
  ...(options.agentId === undefined ? {} : { agentId: options.agentId }),
  ...(options.role === undefined || options.agentId === undefined ? {} : { role: options.role }),
  ...(options.hash === undefined ? {} : { hash: options.hash }),
  ...(override === undefined ? {} : { override }),
  ...(options.collection === undefined || options.collection.length === 0 ? {} : { skills: options.collection.map((c) => ({ name: c.name, stand: c.stand })) }),
});

/** Baut `AgentOptions` aus Rohwerten; leere oder ungültige Werte entfallen. */
export function toAgentOptions(model: string | undefined, effort: string | undefined): AgentOptions {
  return {
    ...(model !== undefined && model !== "" && AGENT_MODEL_PATTERN.test(model) ? { model } : {}),
    ...(effort !== undefined && (EFFORTS as readonly string[]).includes(effort) ? { effort: effort as AgentOptions["effort"] } : {}),
  };
}

const entrySchema = z.object({
  model: z.string().optional(),
  effort: z.enum(EFFORTS).optional(),
  projectId: z.string().max(100).optional(),
  role: z.enum(AGENT_ROLE_IDS).optional(),
  agentId: z.string().max(40).optional(),
  hash: z.string().max(64).optional(),
  override: z
    .object({
      agentId: z.string().max(40).optional(),
      model: z.string().max(128).optional(),
      effort: z.enum(EFFORTS).optional(),
      from: z.object({ agentId: z.string().max(40).optional(), model: z.string().max(128).optional(), effort: z.enum(EFFORTS).optional() }).default({}),
    })
    .optional(),
  skills: z.array(z.object({ name: z.string().max(64), stand: z.string().max(32) })).max(100).optional(),
});
// Version 1 (nur Modell und Aufwand) und 2 bleiben lesbar; geschrieben wird Version 3 (mit den Skills der Sammlung)
const stateSchema = z.object({ version: z.union([z.literal(1), z.literal(2), z.literal(3)]).default(3), runs: z.record(entrySchema).default({}) }).transform((s) => ({ version: 3 as const, runs: s.runs }));
type State = { version: 3; runs: Record<string, RunAgentEntry> };

/**
 * Merkt je Lauf, mit welchem Modell und Aufwand der Server ihn vergeben hat, damit die Laufkarte sie später zeigt. `Run` im SDK
 * bleibt unverändert; die Angabe steht nur beim Server in `<dataDir>/run-agent.json` (Version 2, `{ [runId]: { model?, effort?, projectId?, role?, agentId?, hash? } }`; Version 1 bleibt lesbar),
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

  get(runId: Id): RunAgentEntry {
    const entry = this.state?.runs[runId];
    return entry ? { ...entry } : {};
  }

  /** Alle Einträge je Lauf-ID (nur lesend, ohne Prompttext) */
  entries(): Record<Id, RunAgentEntry> {
    return Object.fromEntries(Object.entries(this.state?.runs ?? {}).map(([id, e]) => [id, { ...e }]));
  }

  /** Merkt die Werte des Laufs (überschreibt: eine Fortsetzung nach Pause kann andere Werte haben). Leer: Eintrag entfällt. */
  async set(runId: Id, options: RunAgentEntry): Promise<void> {
    const empty = Object.keys(options).length === 0;
    await this.mutate((s) => {
      const before = JSON.stringify(s.runs[runId] ?? null);
      if (empty) delete s.runs[runId];
      else s.runs[runId] = { ...options };
      return JSON.stringify(s.runs[runId] ?? null) !== before;
    });
  }

  /** Entfernt den Eintrag des Laufs (Aufbewahrung); `true`, wenn es einen gab. */
  async remove(runId: Id): Promise<boolean> {
    let had = false;
    await this.mutate((s) => {
      had = s.runs[runId] !== undefined;
      delete s.runs[runId];
      return had;
    });
    return had;
  }

  /** Lauf-IDs mit Eintrag (Bereinigung, `RunStateFile`) */
  runIds(): string[] {
    return Object.keys(this.state?.runs ?? {});
  }

  /** Entfernt die Einträge der Läufe in einem einzigen Schreiben (nur wenn etwas entfällt); Rückgabe: Anzahl. Unbekannte IDs zählen nicht. */
  async removeRuns(ids: ReadonlySet<string>): Promise<number> {
    let count = 0;
    await this.mutate((s) => {
      count = 0;
      for (const id of ids) {
        if (s.runs[id] === undefined) continue;
        delete s.runs[id];
        count += 1;
      }
      return count > 0;
    });
    return count;
  }

  private async read(): Promise<State> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.deps.log.warn("run-agent.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 3, runs: {} };
    }
    try {
      return stateSchema.parse(JSON.parse(text));
    } catch (error) {
      this.deps.log.warn("run-agent.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return { version: 3, runs: {} };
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
