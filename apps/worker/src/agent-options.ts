import type { ClaimResponse } from "./api.js";

/**
 * Modell und Aufwand eines Agent-Laufs. Vorrang: Wert aus dem claim (Server: Projekt vor global aus der Web-UI) vor `QUINE_MODEL`/
 * `QUINE_EFFORT` des Workers vor nichts (dann gilt der Standard des Agent-Plugins).
 */
export interface EffectiveAgentOptions {
  model?: string;
  effort?: "low" | "medium" | "high";
}

/**
 * Gleiche Regel wie `MODEL` in `plugins/agent-claude-code/src/args.ts` und `AGENT_MODEL_PATTERN` des Servers (Duplikat, kein Import über
 * die Paketgrenze). Der Server prüft schon; hier nochmals, weil der Worker einem älteren oder fehlerhaften Server nicht blind traut.
 */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,127}$/;
export const EFFORTS = ["low", "medium", "high"] as const;

const validModel = (value: unknown): value is string => typeof value === "string" && MODEL_PATTERN.test(value);
const validEffort = (value: unknown): value is NonNullable<EffectiveAgentOptions["effort"]> => typeof value === "string" && (EFFORTS as readonly string[]).includes(value);

export function effectiveAgentOptions(claim: Pick<ClaimResponse, "agentOptions">, config: { model?: string | undefined; effort?: string | undefined }): EffectiveAgentOptions {
  const fromClaim = claim.agentOptions;
  const model = validModel(fromClaim?.model) ? fromClaim.model : validModel(config.model) ? config.model : undefined;
  const effort = validEffort(fromClaim?.effort) ? fromClaim.effort : validEffort(config.effort) ? config.effort : undefined;
  return { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) };
}

/** Zeile für das Live-Log zu Beginn eines Agent-Laufs */
export function describeAgentOptions(options: EffectiveAgentOptions): string {
  return `Modell: ${options.model ?? "Standard des Agents"} · Aufwand: ${options.effort ?? "Standard des Agents"}`;
}

/** Rollen, die Subagents nutzen dürfen (Entscheidung 0049, Baustein E); Duplikat von `SUBAGENT_ROLES` des Servers, der Worker traut dem Server nicht allein */
export const SUBAGENT_ROLES: readonly string[] = [
  "plan-critic",
  "planner",
  "reviewer",
];
/** Obergrenze gleichzeitiger Subagents (Entscheidung 0049); Duplikat von `MAX_SUBAGENTS` des Servers und `SUBAGENT_MAX` des Plugins */
export const MAX_SUBAGENTS = 4;

/**
 * Höchstzahl gleichzeitiger Subagents aus dem claim: `undefined` = aus (Feld fehlt, älterer Server, Rolle fehlt oder ist nicht erlaubt; fail closed),
 * sonst 1–4 (Standard 3, geklemmt)
 */
export function subagentLimit(agent: ClaimResponse["agentOptions"]): number | undefined {
  if (agent?.subagents !== "on") return undefined;
  if (typeof agent.role !== "string" || !SUBAGENT_ROLES.includes(agent.role)) return undefined;
  const n = agent.maxSubagents;
  if (typeof n !== "number" || !Number.isFinite(n)) return 3;
  return Math.min(MAX_SUBAGENTS, Math.max(1, Math.trunc(n)));
}

/** Zeile für das Live-Log: Agent und Hash der Konfiguration (nur mit Agentenbeschreibung des Servers) */
export function describeAgent(agent: ClaimResponse["agentOptions"]): string | undefined {
  if (agent?.agentId === undefined || !/^[a-z0-9-]{1,40}$/.test(agent.agentId)) return undefined;
  const hash = typeof agent.hash === "string" && /^[0-9a-f]{8,64}$/.test(agent.hash) ? agent.hash : "?";
  const role = typeof agent.role === "string" && /^[a-z-]{1,40}$/.test(agent.role) ? agent.role : "?";
  const max = subagentLimit(agent);
  return `Agent: ${agent.agentId} (Rolle ${role}) · Konfiguration ${hash}${max === undefined ? "" : ` · Subagents: bis zu ${max}`}`;
}
