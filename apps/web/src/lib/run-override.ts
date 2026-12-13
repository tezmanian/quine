/**
 * Abweichung nur für den nächsten Lauf („Nur für diesen Lauf“ bei Wiederholen und Nachbessern): Felder `overrideAgent`,
 * `overrideModel`, `overrideEffort` des Formulars. Leer = keine Abweichung. Die Prüfung hier ist nur Komfort; der Server prüft selbst.
 */

/** Gleiche Regel wie `AGENT_MODEL_PATTERN` im Server */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,127}$/;
export const OVERRIDE_EFFORTS = ["low", "medium", "high"] as const;

export interface RunOverrideBody {
  agentId?: string;
  model?: string;
  effort?: string;
}

export type OverrideResult = { override?: RunOverrideBody; error?: "model" | "effort" };

export function overrideFromForm(form: FormData): OverrideResult {
  const read = (key: string): string => {
    const v = form.get(key);
    return typeof v === "string" ? v.trim() : "";
  };
  const agentId = read("overrideAgent");
  const model = read("overrideModel");
  const effort = read("overrideEffort");
  if (model !== "" && !MODEL_PATTERN.test(model)) return { error: "model" };
  if (effort !== "" && !(OVERRIDE_EFFORTS as readonly string[]).includes(effort)) return { error: "effort" };
  const override: RunOverrideBody = { ...(agentId ? { agentId } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
  return Object.keys(override).length === 0 ? {} : { override };
}
