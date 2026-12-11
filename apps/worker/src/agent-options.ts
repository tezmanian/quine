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
