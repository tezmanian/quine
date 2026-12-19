import type { I18nCtx } from "@/i18n/ctx";
import { MAX_SERVERS_PER_AGENT, assignedFromForm, sameIds } from "./mcp";
import { AGENT_FIELDS, AGENT_ROLE_IDS, type AgentField, type AgentFields, type AgentHistoryEntry, type AgentRoleId, type AgentView, type AgentsView, type PluginCapabilities, type PluginSummary, type ProjectAgentEntry, type SettingsView, type SkillsCheck } from "./types";

/*
 * Reine Logik des Reiters „Agenten“ und der Seite „Agenten-Standards“ (Entscheidung 0036, Baustein B); ohne Browser testbar.
 * Die Regeln spiegeln `apps/server/src/agents.ts` (Gruppenarten, Grenzen, Fähigkeiten). Der Server prüft verbindlich.
 */

/** Rollen in fester Reihenfolge der Oberfläche */
export const ROLE_ORDER: readonly AgentRoleId[] = AGENT_ROLE_IDS;
/** Rollen, deren Agenten parallel laufen (je Schwerpunkt) */
export const PARALLEL_ROLES: readonly AgentRoleId[] = ["planner", "plan-critic", "answerer", "reviewer"];
/** Rollen mit Reihenfolge/Ausweichen: der erste baut, bei Fehler übernimmt der nächste */
export const FALLBACK_ROLES: readonly AgentRoleId[] = ["implementer", "ci-fixer", "conflict-resolver", "learner"];
/** Rollen, die ein Projekt immer braucht (Reviewer zusätzlich, solange `review.agent` nicht `off` ist) */
export const REQUIRED_ROLES: readonly AgentRoleId[] = ["planner", "implementer"];
export const MAX_ACTIVE_PER_ROLE = 5;
export const MAX_FOCUS_LENGTH = 200;
export const MAX_PROMPT_LENGTH = 8000;
export const MAX_NAME_LENGTH = 80;
export const AGENT_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
/** Rollen, die Subagents nutzen dürfen (alphabetisch, ein Eintrag je Zeile); Spiegel von `SUBAGENT_ROLES` in `apps/server/src/agents.ts` (`subagents-web-mirror.test.ts`) */
export const SUBAGENT_ROLES: readonly AgentRoleId[] = [
  "plan-critic",
  "planner",
  "reviewer",
];
/** Obergrenze von `maxSubagents`; Spiegel von `MAX_SUBAGENTS` im Server */
export const MAX_SUBAGENTS = 4;
export const isSubagentRole = (role: AgentRoleId): boolean => SUBAGENT_ROLES.includes(role);
export const EFFORTS = ["low", "medium", "high"] as const;

export type GroupKind = "parallel" | "fallback" | "single";

export const groupKind = (role: AgentRoleId): GroupKind => (PARALLEL_ROLES.includes(role) ? "parallel" : FALLBACK_ROLES.includes(role) ? "fallback" : "single");
export const isRequiredRole = (role: AgentRoleId): boolean => REQUIRED_ROLES.includes(role);

export interface RoleGroup {
  role: AgentRoleId;
  kind: GroupKind;
  required: boolean;
  agents: AgentView[];
  /** Anzahl aktiver Agenten */
  active: number;
}

/** Rollen-Karten: je Rolle (feste Reihenfolge) die Agenten in der Reihenfolge der Liste */
export function roleGroups(agents: readonly AgentView[]): RoleGroup[] {
  return ROLE_ORDER.map((role) => {
    const list = agents.filter((a) => a.role === role);
    return { role, kind: groupKind(role), required: isRequiredRole(role), agents: list, active: list.filter((a) => a.enabled).length };
  });
}

/** „angepasst“: mindestens ein Feld überschreibt den Standard */
export const isCustomized = (agent: Pick<AgentView, "overridden">): boolean => agent.overridden.length > 0;
export const isOverridden = (agent: Pick<AgentView, "overridden"> | undefined, field: AgentField): boolean => agent?.overridden.includes(field) === true;

/** Eintrag der Projektliste aus einem wirksamen Agenten: Kennung, Rolle und nur die überschriebenen Felder */
export function entryOf(agent: AgentView): ProjectAgentEntry {
  const entry: Record<string, unknown> = { id: agent.id, role: agent.role };
  for (const field of agent.overridden) entry[field] = agent[field];
  return entry as ProjectAgentEntry;
}

/** Ganze Liste für `PUT /api/projects/:id/agents` */
export const entriesOf = (agents: readonly AgentView[]): ProjectAgentEntry[] => agents.map(entryOf);

/**
 * Ändert die Reihenfolge eines Agenten innerhalb seiner Rolle (nach oben/unten) und liefert die Gesamtliste für `PUT`.
 * `undefined`, wenn es nicht geht (ganz oben/unten, unbekannt).
 */
export function moveAgent(agents: readonly AgentView[], id: string, direction: "up" | "down"): ProjectAgentEntry[] | undefined {
  const index = agents.findIndex((a) => a.id === id);
  const current = agents[index];
  if (!current) return undefined;
  const step = direction === "up" ? -1 : 1;
  let other = index + step;
  while (other >= 0 && other < agents.length && agents[other]?.role !== current.role) other += step;
  if (other < 0 || other >= agents.length) return undefined;
  const next = [...agents];
  next[index] = agents[other] as AgentView;
  next[other] = current;
  return entriesOf(next);
}

/** Gesamtliste mit geänderter Aktivierung eines Agenten (an/aus) */
export function setEnabled(agents: readonly AgentView[], id: string, enabled: boolean, defaults: Record<AgentRoleId, AgentFields>): ProjectAgentEntry[] {
  return agents.map((a) => {
    const entry = entryOf(a);
    if (a.id !== id) return entry;
    return withField(entry, "enabled", enabled, defaults[a.role]);
  });
}

/** Setzt ein Feld im Eintrag; gleicht der Wert dem Standard, entfällt die Überschreibung. */
function withField(entry: ProjectAgentEntry, field: AgentField, value: AgentFields[AgentField], base: AgentFields): ProjectAgentEntry {
  const copy: Record<string, unknown> = { ...entry };
  if (value === base[field]) delete copy[field];
  else copy[field] = value;
  return copy as ProjectAgentEntry;
}

/** Sichtbare Felder je Plugin (Entscheidung 0036, Abschnitt 8): Subagents nur mit ausdrücklicher Fähigkeit und erlaubter Rolle */
export interface FieldVisibility {
  model: boolean;
  effort: boolean;
  /** Erlaubte Aufwandsstufen (alle, wenn das Plugin nichts nennt) */
  efforts: string[];
  skills: boolean;
  invokeSkills: boolean;
  subagents: boolean;
  maxSubagents: boolean;
  /** Das Plugin kann Subagents, die Rolle darf sie aber nicht: die Oberfläche zeigt nur einen Hinweis */
  subagentsRoleBlocked: boolean;
  /** Zuordnung von MCP-Servern: nur wenn das Plugin Server per HTTP kann (`mcpHttp`) */
  mcpServers: boolean;
}

/**
 * Subagents-Felder nur, wenn das Plugin sie ausdrücklich kann (`caps.subagents === true`, fail closed: ohne Angabe unsichtbar)
 * und die Rolle sie nutzen darf. Ohne Rolle (`undefined`) entfällt nur die Rollenprüfung.
 */
export function fieldVisibility(caps: PluginCapabilities | undefined, role?: AgentRoleId): FieldVisibility {
  const efforts = caps?.efforts === undefined ? [...EFFORTS] : EFFORTS.filter((e) => caps.efforts?.includes(e));
  const skills = caps?.skills !== false;
  const pluginSubagents = caps?.subagents === true;
  const roleAllowed = role === undefined || isSubagentRole(role);
  const subagents = pluginSubagents && roleAllowed;
  return {
    model: caps?.models === undefined || caps.models.length > 0,
    effort: efforts.length > 0,
    efforts,
    skills,
    invokeSkills: skills,
    subagents,
    maxSubagents: subagents,
    subagentsRoleBlocked: pluginSubagents && !roleAllowed,
    mcpServers: caps?.mcpHttp !== false,
  };
}

/** Fähigkeiten des Agent-Plugins nach Kennung (`claude-code` oder Paketname `…plugin-agent-claude-code`) */
export function capabilitiesOf(plugins: readonly Pick<PluginSummary, "name" | "extensionPoint" | "capabilities">[], plugin: string): PluginCapabilities | undefined {
  return plugins.find((p) => p.extensionPoint === "agent" && (p.name === plugin || p.name.endsWith(`plugin-agent-${plugin}`)))?.capabilities;
}

/** Einstellung, die Gemini in der Agentenauswahl freigibt (global, Standard aus; Entscheidung 0046, Baustein B) */
export const GEMINI_SETTING = "agents.gemini.enabled";

/** Agent-Plugins, die laut Einstellungen nicht angeboten werden (heute nur `gemini`, solange `agents.gemini.enabled` nicht an ist) */
export function disabledAgentPlugins(settings: Pick<SettingsView, "global"> | undefined): string[] {
  const entry = settings?.global[GEMINI_SETTING];
  return (entry?.ui ?? entry?.default ?? false) === true ? [] : ["gemini"];
}

/**
 * Kennungen der Agent-Plugins für die Auswahl (Kurzname wie `claude-code`). `disabled`: nicht angebotene Plugins; bereits
 * gewählte (`current`) bleiben sichtbar, auch wenn sie ausgeschaltet sind.
 */
export function agentPluginNames(plugins: readonly Pick<PluginSummary, "name" | "extensionPoint" | "status">[], current: string[] = [], disabled: readonly string[] = []): string[] {
  const names = plugins
    .filter((p) => p.extensionPoint === "agent" && p.status === "loaded")
    .map((p) => (/plugin-agent-(.+)$/.exec(p.name)?.[1] ?? p.name))
    .filter((n) => !disabled.includes(n));
  return [...new Set([...names, ...current.filter((c) => c !== "")])];
}

/** Felder, die in der Oberfläche eines Agenten erscheinen (ohne die vom Plugin nicht unterstützten) */
export function visibleFields(vis: FieldVisibility): AgentField[] {
  return AGENT_FIELDS.filter((f) => (f === "model" ? vis.model : f === "effort" ? vis.effort : f === "skills" ? vis.skills : f === "invokeSkills" ? vis.invokeSkills : f === "subagents" ? vis.subagents : f === "maxSubagents" ? vis.maxSubagents : f === "mcpServers" ? vis.mcpServers : true));
}

/** Ein Skill-Eintrag eines Agenten mit Quelle und Verfügbarkeit */
export interface SkillEntry {
  /** Name wie eingetragen (ggf. mit `repo:`/`quine:`) */
  raw: string;
  name: string;
  /** `repo` (im Repo gefunden oder ausdrücklich), `quine` (Sammlung, ausdrücklich), `unknown` (Quelle nicht bestimmbar) */
  source: "repo" | "quine" | "unknown";
  /** `available`, `missing` (rot), `unknown` („noch nicht geprüft“) */
  status: "available" | "missing" | "unknown";
  /** Gibt es im Repo und in der Sammlung: ohne Präfix gilt das Repo */
  conflict?: boolean;
}

export interface SkillsSummary {
  mode: "all" | "none" | "list";
  entries: SkillEntry[];
  /** Bei „all“: die im Repo gefundenen Namen */
  found: string[];
  /** Bei „all“ oder Liste: Abgleich noch nie gelaufen */
  unchecked: boolean;
}

/**
 * Skills eines Agenten (`all`, `none` oder Komma-Liste) mit Quelle und Verfügbarkeit. Quelle: ausdrückliches Präfix (`repo:`, `quine:`),
 * sonst `repo`, wenn der Name in den gemeldeten Repo-Skills steht. Verfügbarkeit aus `skillsCheck` (fehlend = rot); ohne Abgleich
 * (`known: false`) „noch nicht geprüft“.
 */
export function skillsSummary(skills: string, check: SkillsCheck | undefined, repoNames: readonly string[] = []): SkillsSummary {
  const text = skills.trim();
  const known = check?.known === true;
  if (text === "none") return { mode: "none", entries: [], found: [], unchecked: false };
  if (text === "all" || text === "") return { mode: "all", entries: [], found: known ? [...(check?.available ?? [])] : [...repoNames], unchecked: !known };
  const entries = [...new Set(text.split(",").map((p) => p.trim()).filter((p) => p !== ""))].map((raw): SkillEntry => {
    const m = /^(repo|quine):(.+)$/.exec(raw);
    const name = m?.[2] ?? raw;
    const explicit = m?.[1] as "repo" | "quine" | undefined;
    const inRepo = repoNames.includes(name);
    const source = explicit ?? (inRepo ? "repo" : "unknown");
    let status: SkillEntry["status"] = "unknown";
    const item = check?.items?.find((i) => i.name === name && (explicit === undefined || i.source === explicit));
    if (known) {
      if (check?.missing.includes(raw)) status = "missing";
      else if (check?.available.includes(raw)) status = "available";
    }
    // Die Sammlung in Quine gibt es erst mit Baustein D: ihre Verfügbarkeit ist nicht prüfbar
    if (explicit === "quine" && check?.items === undefined) status = "unknown";
    // Mit dem Abgleich des Servers: Quelle und Verfügbarkeit je Eintrag; die Sammlung gilt live, das Repo nur nach einem gelaufenen Job
    if (item) {
      const fromItem = explicit ?? item.source;
      const unchecked = item.source === "repo" ? !known : explicit === undefined && !known && !item.available;
      return { raw, name, source: fromItem, status: unchecked ? "unknown" : item.available ? "available" : "missing", ...(item.conflict === true ? { conflict: true } : {}) };
    }
    return { raw, name, source, status };
  });
  return { mode: "list", entries, found: [], unchecked: !known };
}

/** Warnungen eines Agenten: Namen fehlender Skills (nur wenn der Abgleich lief) */
export const missingSkills = (agent: Pick<AgentView, "skills" | "skillsCheck">): string[] => (agent.skillsCheck?.known ? agent.skillsCheck.missing : []);

/** Werte des Formulars (nur die gerenderten Felder; fehlende Felder bleiben ungesetzt) */
export type AgentFormValues = Partial<AgentFields>;

/** Liest das Formular: `fields` listet die gerenderten Felder (versteckte Eingabe), Schalter fehlen, wenn sie aus sind. */
export function valuesFromForm(get: (key: string) => string | null): AgentFormValues {
  const rendered = new Set((get("fields") ?? "").split(",").filter((f): f is AgentField => (AGENT_FIELDS as readonly string[]).includes(f)));
  const out: Record<string, unknown> = {};
  for (const field of rendered) {
    const raw = get(field);
    if (field === "invokeSkills" || field === "enabled") out[field] = raw === "on" || raw === "true";
    else if (field === "maxSubagents") out[field] = Number.parseInt(raw ?? "", 10);
    else if (field === "subagents") out[field] = raw === "on" ? "on" : "off";
    else if (field === "skills") out[field] = skillsFromInput(raw ?? "");
    else if (field === "mcpServers") out[field] = assignedFromForm((raw ?? "").split(","));
    else out[field] = (raw ?? "").trim();
  }
  return out as AgentFormValues;
}

/** Eingabe der Skills: `all`, `none` oder Liste; Leerraum um die Namen entfällt, leer = `all` */
export function skillsFromInput(input: string): string {
  const text = input.trim();
  if (text === "") return "all";
  if (text === "all" || text === "none") return text;
  return text.split(/[,\n]/).map((p) => p.trim()).filter((p) => p !== "").join(", ");
}

export interface FormContext {
  role: AgentRoleId;
  /** Neuer Agent: Kennung wird geprüft */
  id?: string;
  /** Kennungen, die es im Projekt schon gibt (nur bei neuem Agenten) */
  takenIds?: readonly string[];
  /** Andere Agenten derselben Rolle, die aktiv sind (ohne den bearbeiteten) */
  otherActive: number;
}

/** Fehler je Feld (Schlüssel `agents.error.<code>` in den Sprachdateien) */
export type FormErrors = Partial<Record<AgentField | "id", string>>;

/** Prüft die Eingaben wie der Server: Name, Kennung, Schwerpunkt-Pflicht bei mehreren parallelen Agenten, Längen. Fehler = Codes. */
export function validateAgentForm(values: AgentFormValues, ctx: FormContext): FormErrors {
  const errors: FormErrors = {};
  if (ctx.id !== undefined) {
    if (!AGENT_ID_PATTERN.test(ctx.id)) errors.id = "idPattern";
    else if (ctx.takenIds?.includes(ctx.id)) errors.id = "idTaken";
  }
  if (values.name !== undefined && (values.name === "" || values.name.length > MAX_NAME_LENGTH)) errors.name = "name";
  if (values.focus !== undefined && values.focus.length > MAX_FOCUS_LENGTH) errors.focus = "focusLength";
  if (values.prompt !== undefined && values.prompt.length > MAX_PROMPT_LENGTH) errors.prompt = "promptLength";
  if (values.mcpServers !== undefined && values.mcpServers.length > MAX_SERVERS_PER_AGENT) errors.mcpServers = "mcpTooMany";
  if (values.maxSubagents !== undefined && !(Number.isInteger(values.maxSubagents) && values.maxSubagents >= 1 && values.maxSubagents <= MAX_SUBAGENTS)) errors.maxSubagents = "maxSubagents";
  if (values.subagents === "on" && !isSubagentRole(ctx.role)) errors.subagents = "subagentsRole";
  if (values.enabled !== false && PARALLEL_ROLES.includes(ctx.role) && ctx.otherActive >= 1 && (values.focus ?? "") === "" && errors.focus === undefined) errors.focus = "focusRequired";
  if (values.enabled !== false && ctx.otherActive + 1 > MAX_ACTIVE_PER_ROLE) errors.enabled = "tooMany";
  return errors;
}

/** Ob der Schwerpunkt Pflicht ist: aktiver Agent einer parallelen Rolle mit mindestens einem weiteren aktiven Agenten */
export const focusRequired = (role: AgentRoleId, otherActive: number): boolean => PARALLEL_ROLES.includes(role) && otherActive >= 1;

/**
 * Eintrag des Agenten nach dem Speichern: Kennung, Rolle und nur die Felder, die vom Standard abweichen. Gleich dem Standard =
 * Überschreibung entfällt. Felder, die nicht im Formular standen (ausgeblendet oder nicht geändert), behalten ihre Überschreibung,
 * soweit `keepHidden` es zulässt (vom Plugin nicht unterstützte Felder fallen weg).
 */
export function entryFromForm(args: { id: string; role: AgentRoleId; defaults: AgentFields; values: AgentFormValues; current?: AgentView; unsupported?: readonly AgentField[] }): ProjectAgentEntry {
  const { id, role, defaults, values, current, unsupported = [] } = args;
  const entry: Record<string, unknown> = { id, role };
  for (const field of AGENT_FIELDS) {
    // Ein altes `on` bei einer Rolle ohne Subagents wird auf `off` gesetzt (der Server lehnt `on` dort ab, das Formular zeigt keinen Schalter)
    const forcedOff = field === "subagents" && !isSubagentRole(role);
    if (unsupported.includes(field) && !forcedOff) continue;
    const value = forcedOff ? "off" : field in values ? values[field] : current && isOverridden(current, field) ? current[field] : undefined;
    if (value === undefined || (Array.isArray(value) && Array.isArray(defaults[field]) ? sameIds(value, defaults[field] as string[]) : value === defaults[field])) continue;
    entry[field] = value;
  }
  return entry as ProjectAgentEntry;
}

/** Felder, die sich gegenüber dem Eintrag geändert haben (für die Anzeige „angepasst“ nach dem Speichern) */
export function overriddenFields(entry: ProjectAgentEntry): AgentField[] {
  return AGENT_FIELDS.filter((f) => entry[f] !== undefined);
}

/** Kennung für einen neuen Agenten aus dem Namen: a-z, 0-9, `-`; bei Kollision mit Zähler */
export function suggestId(name: string, role: AgentRoleId, taken: readonly string[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36);
  const base = slug === "" ? role : slug;
  if (!taken.includes(base)) return base;
  let n = 2;
  while (taken.includes(`${base.slice(0, 36)}-${n}`)) n++;
  return `${base.slice(0, 36)}-${n}`;
}

/** Hinweis „erbt Standards“: das Projekt hat keine eigene Liste */
export const inheritsDefaults = (view: Pick<AgentsView, "inherited">): boolean => view.inherited;

/** Kosten nur anzeigen, wenn der Server sie liefert */
export function hasUsage(agent: Pick<AgentView, "usage">): boolean {
  const u = agent.usage;
  return u !== undefined && (u.costUsd !== undefined || u.tokens !== undefined || u.runs !== undefined);
}

/** Alte Einstellungen, die der Reiter „Agenten“ ersetzt (Modell, Aufwand, Prompt und Skills je Rolle); `skills.paths` bleibt */
// `skills.<rolle>.invoke` bleibt sichtbar: Der ausdrückliche Aufruf hat im Agentenprofil kein Gegenstück (dort nur der Hinweis `invokeSkills`).
export const LEGACY_AGENT_SETTING = /^(agent\.(model|effort)\.|prompts\.|skills\.(?!paths$|[a-z-]+\.invoke$))/;

export const isLegacyAgentSetting = (key: string): boolean => LEGACY_AGENT_SETTING.test(key);

/** Entfernt die abgelösten Einstellungen aus einer Liste (Darstellung; das Register des Servers bleibt unverändert) */
export function withoutLegacyAgentSettings<T extends { key: string }>(items: readonly T[]): T[] {
  return items.filter((i) => !isLegacyAgentSetting(i.key));
}

/** Wie viele Projekte erben die Standards (keine eigene Liste)? Der Server nennt das nicht; die Seite zeigt es nur, wenn es bekannt ist. */
export function inheritingCount(views: readonly Pick<AgentsView, "inherited">[]): number {
  return views.filter((v) => v.inherited).length;
}

/**
 * Zeile im Verlauf eines Agenten: „Ada, 11.12.2026 14:03: Feld Prompt: „alt…“ → „neu…““. Alte Einträge ohne Feld zeigen nur die
 * Prompt-Länge bzw. „Agent entfernt“; fehlt ein Wert (nicht gespeichert), steht „nicht angezeigt“, ein leerer Wert heißt „leer“.
 */
export function historyLine(entry: AgentHistoryEntry, { t, format }: I18nCtx): string {
  const quote = (v: string): string => (v === "" ? t("agents.history.empty") : t("agents.history.quote", { value: v }));
  let what: string;
  if (entry.field === undefined) {
    if (entry.action === "reset") what = t("agents.history.removed");
    else what = entry.length === undefined ? t("agents.history.unknown") : t("agents.history.legacySet", { length: entry.length });
  } else {
    const field = (AGENT_FIELDS as readonly string[]).includes(entry.field) ? t(`agents.field.${entry.field}`) : entry.field;
    const old = entry.old === undefined ? t("agents.history.hidden") : quote(entry.old);
    what =
      entry.action === "reset"
        ? t("agents.history.reset", { field, old })
        : t("agents.history.set", { field, old, new: entry.new === undefined ? t("agents.history.hidden") : quote(entry.new) });
  }
  return t("agents.history.line", { by: entry.by, at: format.dateTime(entry.at), what });
}
