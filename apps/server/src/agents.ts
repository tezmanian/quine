import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Logger } from "@quine/plugin-sdk";
import { AGENT_MODEL_PATTERN, MAX_PROMPT_LENGTH, validateSkillList } from "./settings.js";

/**
 * Agenten je Projekt (Entscheidung 0036, Baustein A). Die Standards liegen in `<dataDir>/agents.json` (je Rolle ein Standard-Agent),
 * die Agenten eines Projekts in `<dataDir>/projects/<id>/agents.json` als Überschreibungen je Feld: Fehlt ein Feld, erbt der Agent
 * vom Standard seiner Rolle. Nur der Server schreibt (atomar, serialisiert). Eine kaputte Datei gilt als leer (mit Warnung).
 */

export const AGENT_ROLE_IDS = ["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"] as const;
export type AgentRoleId = (typeof AGENT_ROLE_IDS)[number];

/** Rollen, deren Agenten parallel laufen (Schwerpunkt Pflicht, sobald es mehrere gibt); mehrere Planer schreiben Varianten (Baustein C) */
export const PARALLEL_ROLES: readonly AgentRoleId[] = ["planner", "plan-critic", "answerer", "reviewer"];
/** Rollen mit Ausweichen: der erste aktive Agent baut, bei Limit/Zeit/Fehler der nächste */
export const FALLBACK_ROLES: readonly AgentRoleId[] = ["implementer", "ci-fixer", "conflict-resolver", "learner"];
/** Pflichtrollen (Reviewer nur, solange `review.agent` ≠ `off`) */
export const REQUIRED_ROLES: readonly AgentRoleId[] = ["planner", "implementer"];

/** Rollen, die Subagents nutzen dürfen (Entscheidung 0049, Baustein E): Planer, Plan-Kritiker, Reviewer; nie die Umsetzung und die übrigen Rollen */
export const SUBAGENT_ROLES: readonly AgentRoleId[] = [
  "plan-critic",
  "planner",
  "reviewer",
];
/** Obergrenze gleichzeitiger Subagents je Lauf (Entscheidung 0049, Abschnitt 4, Offener Punkt 2); gleich im Plugin und im Worker */
export const MAX_SUBAGENTS = 4;
export const isSubagentRole = (role: unknown): boolean => SUBAGENT_ROLES.includes(role as AgentRoleId);
/** Klemmt `maxSubagents` auf 1 bis `MAX_SUBAGENTS` (alte gespeicherte Werte 5–8, Unsinn ⇒ Standard 3) */
export const clampMaxSubagents = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) ? Math.min(MAX_SUBAGENTS, Math.max(1, Math.trunc(n))) : 3);

export const MAX_ACTIVE_PER_ROLE = 5;
export const MAX_FOCUS_LENGTH = 200;
export const MAX_NAME_LENGTH = 80;
export const AGENT_ID_PATTERN = /^[a-z0-9-]{1,40}$/;
export const MAX_MCP_SERVERS_PER_AGENT = 5;
export const AGENT_EFFORTS = ["", "low", "medium", "high"] as const;

/** Muster typischer Zugangsdaten; freie Texte eines Agenten dürfen keine enthalten (gleiche Familie wie die Prüfung des Workers vor dem Push) */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /ghp_[A-Za-z0-9]{20,}/,
  /github_pat_[A-Za-z0-9_]{20,}/,
  /sk-ant-[A-Za-z0-9_-]{10,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /glpat-[A-Za-z0-9_-]{20,}/,
  /xox[abp]-[A-Za-z0-9-]{10,}/,
  /\bquine_[A-Za-z0-9_-]{20,}/,
];
export const hasTokenPattern = (text: string): boolean => TOKEN_PATTERNS.some((p) => p.test(text));
/** Ersetzt alle Treffer der Zugangsdaten-Muster durch `replacement` (Standard `***`) */
export const redactTokenPatterns = (text: string, replacement = "***"): string => TOKEN_PATTERNS.reduce((t, p) => t.replace(new RegExp(p.source, "g"), () => replacement), text);
const noToken = (text: string): boolean => !hasTokenPattern(text);
const NO_TOKEN = "Der Text enthält ein Muster, das wie ein Zugangsdatum aussieht; Geheimnisse gehören nicht in einen Agenten";

/** Felder eines Agenten ohne `id` und `role` (das sind die vererbbaren Felder) */
const fields = {
  name: z.string().trim().min(1).max(MAX_NAME_LENGTH).refine(noToken, NO_TOKEN),
  plugin: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, "Ungültige Plugin-Kennung"),
  model: z.string().max(128).refine((v) => v === "" || AGENT_MODEL_PATTERN.test(v), "Ungültiger Modellname"),
  effort: z.enum(AGENT_EFFORTS),
  focus: z.string().max(MAX_FOCUS_LENGTH).refine(noToken, NO_TOKEN),
  prompt: z.string().max(MAX_PROMPT_LENGTH).refine(noToken, NO_TOKEN),
  /** Wie `skills.<rolle>`: `all`, `none` oder Komma-Liste von Skill-Namen (verlustfreie Übernahme der alten Einstellung) */
  skills: z.string().max(1000).refine((v) => validateSkillList(v) === null, "skills: all, none oder eine Liste gültiger Skill-Namen"),
  invokeSkills: z.boolean(),
  subagents: z.enum(["off", "on"]),
  maxSubagents: z.number().int().min(1).max(MAX_SUBAGENTS),
  /** Kennungen der MCP-Server des Projekts (Entscheidung 0037); Standard keiner, höchstens 5 je Agent */
  mcpServers: z.array(z.string().regex(AGENT_ID_PATTERN, "MCP-Server-Kennung ungültig")).max(MAX_MCP_SERVERS_PER_AGENT, `Höchstens ${MAX_MCP_SERVERS_PER_AGENT} MCP-Server je Agent`).refine((l) => new Set(l).size === l.length, "MCP-Server doppelt zugeordnet"),
  enabled: z.boolean(),
};
export const FIELD_NAMES = Object.keys(fields) as (keyof typeof fields)[];
export type AgentField = (typeof FIELD_NAMES)[number];

const idField = z.string().regex(AGENT_ID_PATTERN, "id: 1 bis 40 Zeichen aus a-z, 0-9 und -");
const roleField = z.enum(AGENT_ROLE_IDS);

export const agentSchema = z.object({ id: idField, role: roleField, ...fields }).strict();
export type Agent = z.infer<typeof agentSchema>;

/** Standard einer Rolle: alle Felder; `id` und `role` sind fest */
export const defaultEntrySchema = z.object(fields).strict();
export type AgentDefault = z.infer<typeof defaultEntrySchema>;

/** Agent eines Projekts: nur `id`, `role` und die überschriebenen Felder */
export const projectAgentSchema = z.object({ id: idField, role: roleField, ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.optional()])) } as { [K in AgentField]: z.ZodOptional<(typeof fields)[K]> } & { id: typeof idField; role: typeof roleField }).strict();
export type ProjectAgent = z.infer<typeof projectAgentSchema>;

const BASE: AgentDefault = { name: "", plugin: "claude-code", model: "", effort: "", focus: "", prompt: "", skills: "all", invokeSkills: false, subagents: "off", maxSubagents: 3, mcpServers: [], enabled: false };

/** Eingebaute Standards (Quine bringt je Rolle einen mit); Planer, Developer und Reviewer sind an, Prüfer und die übrigen aus */
export const BUILTIN_DEFAULTS: Readonly<Record<AgentRoleId, AgentDefault>> = {
  planner: { ...BASE, name: "Planner", enabled: true },
  "plan-critic": { ...BASE, name: "Plan critic" },
  answerer: { ...BASE, name: "Answerer" },
  implementer: { ...BASE, name: "Developer", enabled: true },
  "ci-fixer": { ...BASE, name: "CI fixer" },
  "conflict-resolver": { ...BASE, name: "Conflict resolver" },
  reviewer: { ...BASE, name: "Reviewer", enabled: true },
  learner: { ...BASE, name: "Learner" },
};

export type Defaults = Record<AgentRoleId, AgentDefault>;

/** Standard-Kennung des Standard-Agenten einer Rolle */
export const defaultAgentId = (role: AgentRoleId): string => role;

/** Wirksamer Agent plus Hash seiner Konfiguration */
export interface ResolvedAgent extends Agent {
  /** SHA-256 (hex, 16 Zeichen) über das kanonische JSON der wirksamen Felder */
  hash: string;
  /** Felder, die das Projekt überschreibt (für „angepasst“ in der Web-UI) */
  overridden: AgentField[];
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Stabiler Hash einer wirksamen Konfiguration (unabhängig von der Reihenfolge der Schlüssel) */
export function configHash(agent: Agent): string {
  return createHash("sha256").update(canonical(agent)).digest("hex").slice(0, 16);
}

/** Wirksame Konfiguration: Standard der Rolle, darüber die Überschreibungen des Projekts je Feld */
export function resolveAgent(defaults: Defaults, entry: ProjectAgent): ResolvedAgent {
  const base = defaults[entry.role];
  const effective: Record<string, unknown> = { id: entry.id, role: entry.role };
  const overridden: AgentField[] = [];
  for (const field of FIELD_NAMES) {
    const own = entry[field];
    if (own !== undefined) overridden.push(field);
    effective[field] = own !== undefined ? own : base[field];
  }
  const agent = effective as unknown as Agent;
  return { ...agent, hash: configHash(agent), overridden };
}

/** Standard-Agent einer Rolle als Agent (für Projekte ohne eigene Datei) */
export function defaultAgent(defaults: Defaults, role: AgentRoleId): ResolvedAgent {
  return resolveAgent(defaults, { id: defaultAgentId(role), role });
}

export interface LimitContext {
  /** `review.agent` ≠ `off`: Dann ist mindestens ein aktiver Reviewer Pflicht */
  reviewEnabled: boolean;
}

/**
 * Grenzen über die ganze Liste: eindeutige Kennungen, höchstens 5 aktive je Rolle, Schwerpunkt Pflicht bei mehreren aktiven
 * parallelen Agenten (jeweils eigener, nicht leerer), Pflichtrollen. Liefert Meldungen (leer = in Ordnung).
 */
export function checkLimits(agents: readonly Agent[], context: LimitContext): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const a of agents) {
    if (seen.has(a.id)) problems.push(`Die Kennung ${a.id} kommt mehrfach vor`);
    seen.add(a.id);
  }
  for (const role of AGENT_ROLE_IDS) {
    const active = agents.filter((a) => a.role === role && a.enabled);
    if (active.length > MAX_ACTIVE_PER_ROLE) problems.push(`Rolle ${role}: höchstens ${MAX_ACTIVE_PER_ROLE} aktive Agenten`);
    if (PARALLEL_ROLES.includes(role) && active.length > 1) {
      const foci = active.map((a) => a.focus.trim());
      if (foci.some((f) => f === "")) problems.push(`Rolle ${role}: Bei mehreren aktiven Agenten braucht jeder einen Schwerpunkt (focus)`);
      else if (new Set(foci.map((f) => f.toLowerCase())).size !== foci.length) problems.push(`Rolle ${role}: Die Schwerpunkte müssen sich unterscheiden`);
    }
    for (const a of active.concat(agents.filter((x) => x.role === role && !x.enabled))) if (a.subagents === "on" && !isSubagentRole(role)) problems.push(`Agent ${a.id} (Rolle ${role}): Subagents sind für diese Rolle nicht erlaubt (nur Planer, Plan-Kritiker, Reviewer)`);
    const required = REQUIRED_ROLES.includes(role) || (role === "reviewer" && context.reviewEnabled);
    if (required && active.length === 0) problems.push(`Rolle ${role}: Mindestens ein aktiver Agent ist Pflicht`);
  }
  return problems;
}

/** Gespeicherte Werte über der Obergrenze (früher bis 8) werden beim Laden geklemmt statt die Datei zu verwerfen; nur das Schreiben validiert streng */
export const clampStored = (entry: unknown): unknown => {
  if (entry === null || typeof entry !== "object") return entry;
  const e = entry as { maxSubagents?: unknown };
  return typeof e.maxSubagents === "number" && Number.isInteger(e.maxSubagents) && e.maxSubagents > MAX_SUBAGENTS ? { ...e, maxSubagents: MAX_SUBAGENTS } : entry;
};
const clampDefaults = (raw: unknown): unknown => {
  if (raw === null || typeof raw !== "object") return raw;
  const r = raw as { defaults?: unknown };
  if (r.defaults === null || typeof r.defaults !== "object" || Array.isArray(r.defaults)) return raw;
  return { ...r, defaults: Object.fromEntries(Object.entries(r.defaults).map(([k, v]) => [k, clampStored(v)])) };
};
const clampProject = (raw: unknown): unknown => {
  if (raw === null || typeof raw !== "object") return raw;
  const r = raw as { agents?: unknown };
  return Array.isArray(r.agents) ? { ...r, agents: r.agents.map(clampStored) } : raw;
};
const defaultsFileSchema = z.object({ version: z.literal(1).default(1), defaults: z.record(defaultEntrySchema.partial().strict()).default({}) });
const projectFileSchema = z.object({ version: z.literal(1).default(1), agents: z.array(projectAgentSchema).default([]) });

/** Atomare, serialisierte JSON-Datei (tmp + rename) mit Lesen: kaputt = leer mit Warnung */
class JsonFile<T> {
  private chain: Promise<unknown> = Promise.resolve();
  constructor(
    private readonly file: string,
    private readonly parse: (raw: unknown) => T,
    private readonly log: Logger,
  ) {}

  async read(): Promise<T | undefined> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.log.warn("agents.json konnte nicht gelesen werden; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return undefined;
    }
    try {
      return this.parse(JSON.parse(text));
    } catch (error) {
      this.log.warn("agents.json ist beschädigt und wird ignoriert; es gilt: leer", { message: String(error instanceof Error ? error.message : error).split("\n")[0] });
      return undefined;
    }
  }

  write(value: unknown): Promise<void> {
    const run = this.chain.then(async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, "utf8");
      await rename(tmp, this.file);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }
}

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]{1,100}$/;

export class AgentStore {
  private defaults: Defaults | undefined;
  private readonly projects = new Map<string, ProjectAgent[]>();
  private readonly defaultsFile: JsonFile<z.infer<typeof defaultsFileSchema>>;
  private readonly projectFiles = new Map<string, JsonFile<z.infer<typeof projectFileSchema>>>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: { dataDir: string; log: Logger }) {
    this.defaultsFile = new JsonFile(join(deps.dataDir, "agents.json"), (raw) => defaultsFileSchema.parse(clampDefaults(raw)), deps.log);
  }

  /** Gibt es `agents.json` (gültig)? Fehlt sie oder ist sie kaputt, läuft die Übernahme. */
  async hasDefaultsFile(): Promise<boolean> {
    return (await this.defaultsFile.read()) !== undefined;
  }

  async load(): Promise<void> {
    const file = await this.defaultsFile.read();
    this.defaults = mergeDefaults(file?.defaults ?? {});
  }

  /** Nur die Abweichungen der Standards von den eingebauten (für Export und Datei) */
  exportDefaults(): Record<string, Partial<AgentDefault>> {
    return diffDefaults(this.getDefaults());
  }

  getDefaults(): Defaults {
    return structuredClone(this.defaults ?? mergeDefaults({}));
  }

  /** Ersetzt die Standards (nur die genannten Felder je Rolle weichen von den eingebauten ab); prüft jede Rolle vollständig. */
  async setDefaults(next: Partial<Record<AgentRoleId, Partial<AgentDefault>>>): Promise<Defaults> {
    const merged = mergeDefaults(next);
    for (const role of AGENT_ROLE_IDS) defaultEntrySchema.parse(merged[role]);
    await this.serialize(async () => {
      await this.defaultsFile.write({ version: 1, defaults: diffDefaults(merged) });
      this.defaults = merged;
    });
    return this.getDefaults();
  }

  private fileOf(projectId: string): JsonFile<z.infer<typeof projectFileSchema>> {
    if (!SAFE_PROJECT_ID.test(projectId)) throw new Error(`Ungültige Projektkennung: ${JSON.stringify(projectId.slice(0, 40))}`);
    let file = this.projectFiles.get(projectId);
    if (!file) {
      file = new JsonFile(join(this.deps.dataDir, "projects", projectId, "agents.json"), (raw) => projectFileSchema.parse(clampProject(raw)), this.deps.log);
      this.projectFiles.set(projectId, file);
    }
    return file;
  }

  /** Eigene Agenten des Projekts (nur Überschreibungen); `undefined` = das Projekt hat keine Datei (es gelten die Standards) */
  async projectAgents(projectId: string): Promise<ProjectAgent[] | undefined> {
    const cached = this.projects.get(projectId);
    if (cached) return structuredClone(cached);
    const file = await this.fileOf(projectId).read();
    if (!file) return undefined;
    this.projects.set(projectId, file.agents);
    return structuredClone(file.agents);
  }

  async setProjectAgents(projectId: string, agents: ProjectAgent[]): Promise<void> {
    for (const a of agents) projectAgentSchema.parse(a);
    await this.serialize(async () => {
      await this.fileOf(projectId).write({ version: 1, agents });
      this.projects.set(projectId, structuredClone(agents));
    });
  }

  /** Wirksame Agenten des Projekts; ohne Datei der Standard-Agent je Rolle (nur die aktiven Standards). */
  async effective(projectId: string): Promise<ResolvedAgent[]> {
    const defaults = this.getDefaults();
    const own = await this.projectAgents(projectId);
    if (own === undefined) return AGENT_ROLE_IDS.filter((r) => defaults[r].enabled).map((r) => defaultAgent(defaults, r));
    return own.map((e) => resolveAgent(defaults, e));
  }

  /** Liest die Dateien aller genannten Projekte in den Speicher (für `effectiveCached`) */
  async preload(projectIds: readonly string[]): Promise<void> {
    for (const id of projectIds) if (SAFE_PROJECT_ID.test(id)) await this.projectAgents(id);
  }

  /** Wie `effective`, aber synchron aus dem Speicher: Projekte ohne gelesene Datei gelten als ohne Datei (Standards). */
  effectiveCached(projectId: string): ResolvedAgent[] {
    const defaults = this.getDefaults();
    const own = this.projects.get(projectId);
    if (own === undefined) return AGENT_ROLE_IDS.filter((r) => defaults[r].enabled).map((r) => defaultAgent(defaults, r));
    return own.map((e) => resolveAgent(defaults, e));
  }

  private serialize(fn: () => Promise<void>): Promise<void> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }
}

function mergeDefaults(partial: Partial<Record<string, Partial<AgentDefault>>>): Defaults {
  const out = {} as Defaults;
  for (const role of AGENT_ROLE_IDS) out[role] = { ...BUILTIN_DEFAULTS[role], ...(partial[role] ?? {}) };
  return out;
}

/** Nur Abweichungen von den eingebauten Standards schreiben, damit spätere Änderungen der eingebauten Werte ankommen */
function diffDefaults(defaults: Defaults): Record<string, Partial<AgentDefault>> {
  const out: Record<string, Partial<AgentDefault>> = {};
  for (const role of AGENT_ROLE_IDS) {
    const diff: Record<string, unknown> = {};
    for (const f of FIELD_NAMES) if (canonical(defaults[role][f]) !== canonical(BUILTIN_DEFAULTS[role][f])) diff[f] = defaults[role][f];
    if (Object.keys(diff).length > 0) out[role] = diff as Partial<AgentDefault>;
  }
  return out;
}

/** Fähigkeiten eines Agent-Plugins aus `quine-plugin.json` (`capabilities`) */
export interface PluginCapabilities {
  /** Muster (RegExp-Quelltext) erlaubter Modellnamen */
  models?: string[];
  efforts?: string[];
  skills?: boolean;
  subagents?: boolean;
  /** MCP-Server per HTTP (Entscheidung 0037) */
  mcpHttp?: boolean;
  /** Der Agent kann Bilder lesen (Vorschau je PR) */
  images?: boolean;
}

/**
 * Felder, die das Plugin nicht unterstützt, mit Hinweis (Entscheidung 0036, Abschnitt 8): Der Server ignoriert sie (setzt sie auf
 * den Standard zurück bzw. lässt sie weg). Ohne Angabe (`caps` fehlt) wird nichts ignoriert.
 */
export function unsupportedFields(entry: Partial<Record<AgentField, unknown>>, caps: PluginCapabilities | undefined): { field: AgentField; reason: string }[] {
  if (caps === undefined) return [];
  const out: { field: AgentField; reason: string }[] = [];
  const model = entry.model;
  if (typeof model === "string" && model !== "" && caps.models !== undefined && !caps.models.some((m) => safeTest(m, model))) out.push({ field: "model", reason: "Das Plugin kennt dieses Modell nicht" });
  const effort = entry.effort;
  if (typeof effort === "string" && effort !== "" && caps.efforts !== undefined && !caps.efforts.includes(effort)) out.push({ field: "effort", reason: "Das Plugin unterstützt diese Aufwandsstufe nicht" });
  if (caps.skills === false) for (const f of ["skills", "invokeSkills"] as const) if (entry[f] !== undefined) out.push({ field: f, reason: "Das Plugin unterstützt keine Skills" });
  if (caps.subagents === false) for (const f of ["subagents", "maxSubagents"] as const) if (entry[f] !== undefined && entry[f] !== "off") out.push({ field: f, reason: "Das Plugin unterstützt keine Subagents" });
  if (caps.mcpHttp === false && Array.isArray(entry.mcpServers) && entry.mcpServers.length > 0) out.push({ field: "mcpServers", reason: "Das Plugin unterstützt keine MCP-Server per HTTP" });
  return out;
}

function safeTest(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    return false;
  }
}
