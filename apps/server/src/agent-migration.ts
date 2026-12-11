import type { Logger } from "@quine/plugin-sdk";
import { AGENT_ROLE_IDS, BUILTIN_DEFAULTS, FIELD_NAMES, defaultEntrySchema, type AgentDefault, type AgentField, type AgentRoleId, type AgentStore, type ProjectAgent } from "./agents.js";
import type { SettingValue } from "./settings.js";

/**
 * Übernahme der alten Einstellungen in Agenten (Entscheidung 0036, Abschnitt 7). Läuft beim ersten Start, wenn `agents.json` fehlt:
 *
 * - globale `agent.model.*`, `agent.effort.*`, `prompts.*`, `skills.*` → Standards der vier alten Rollen;
 * - Projektwerte → Überschreibungen im Projekt (Vorrang Projekt vor global wie bisher);
 * - `planning.critics = n` → n Prüfer mit Schwerpunkt „allgemein 1…n“.
 *
 * Die alten Schlüssel bleiben unverändert (Fallback, nicht gelöscht). Eine vorhandene `agents.json` wird nie überschrieben.
 */

const LEGACY_ROLES: readonly AgentRoleId[] = ["planner", "plan-critic", "implementer", "reviewer"];
type Values = Record<string, SettingValue>;

/** Alte Einstellungen einer Rolle als Felder eines Agenten (nur gesetzte Werte) */
export function legacyFields(role: AgentRoleId, values: Values): Partial<AgentDefault> {
  if (!LEGACY_ROLES.includes(role)) return {};
  const out: Record<string, unknown> = {};
  const model = values[`agent.model.${role}`];
  const effort = values[`agent.effort.${role}`];
  const prompt = values[`prompts.${role}`];
  const skills = values[`skills.${role}`];
  if (typeof model === "string") out.model = model;
  if (typeof effort === "string") out.effort = effort;
  if (typeof prompt === "string") out.prompt = prompt;
  if (typeof skills === "string") out.skills = skills;
  return out as Partial<AgentDefault>;
}

/** Nimmt nur Felder, die das Schema der Agenten annimmt; der Rest bleibt in den alten Schlüsseln (Fallback) */
function acceptable(role: AgentRoleId, fields: Partial<AgentDefault>, where: string, log: Logger): Partial<AgentDefault> {
  const out: Record<string, unknown> = {};
  for (const field of FIELD_NAMES) {
    const value = fields[field];
    if (value === undefined) continue;
    if (defaultEntrySchema.safeParse({ ...BUILTIN_DEFAULTS[role], [field]: value }).success) out[field] = value;
    else log.warn("Übernahme: ein alter Wert passt nicht zum Agentenmodell und bleibt in den alten Einstellungen", { where, role, field });
  }
  return out as Partial<AgentDefault>;
}

export async function migrateAgents(deps: { store: AgentStore; values: { global: Values; projects: Record<string, Values> }; log: Logger }): Promise<{ migrated: boolean; projects: string[] }> {
  const { store, values, log } = deps;
  if (await store.hasDefaultsFile()) return { migrated: false, projects: [] };

  const defaults: Partial<Record<AgentRoleId, Partial<AgentDefault>>> = {};
  for (const role of LEGACY_ROLES) {
    const fields = acceptable(role, legacyFields(role, values.global), "global", log);
    if (Object.keys(fields).length > 0) defaults[role] = fields;
  }
  await store.setDefaults(defaults);
  const effectiveDefaults = store.getDefaults();

  const migratedProjects: string[] = [];
  for (const [projectId, own] of Object.entries(values.projects)) {
    const critics = typeof own["planning.critics"] === "number" ? Math.max(0, Math.floor(own["planning.critics"])) : 0;
    const overrides = {} as Record<AgentRoleId, Partial<AgentDefault>>;
    for (const role of LEGACY_ROLES) overrides[role] = acceptable(role, legacyFields(role, own), projectId, log);
    const hasOverride = LEGACY_ROLES.some((r) => Object.keys(overrides[r]).length > 0);
    if (!hasOverride && critics === 0) continue; // nichts Eigenes: das Projekt erbt die Standards

    const agents: ProjectAgent[] = [];
    for (const role of AGENT_ROLE_IDS) {
      if (role === "plan-critic") {
        for (let i = 1; i <= critics; i++) {
          agents.push({ ...(overrides[role] as Partial<Record<AgentField, never>>), id: `plan-critic-${i}`, role, name: `Plan critic ${i}`, focus: `allgemein ${i}`, enabled: true } as ProjectAgent);
        }
        continue;
      }
      if (!effectiveDefaults[role].enabled) continue;
      agents.push({ ...(overrides[role] as object), id: role, role } as ProjectAgent);
    }
    await store.setProjectAgents(projectId, agents);
    migratedProjects.push(projectId);
  }
  log.info("Agenten aus den alten Einstellungen übernommen", { projects: migratedProjects.length });
  return { migrated: true, projects: migratedProjects };
}
