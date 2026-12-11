import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { AGENT_ROLE_IDS, FIELD_NAMES, agentSchema, hasTokenPattern, checkLimits, defaultEntrySchema, projectAgentSchema, resolveAgent, unsupportedFields, type AgentDefault, type AgentField, type AgentRoleId, type ProjectAgent, type ResolvedAgent } from "./agents.js";
import { ApiError, notFound } from "./errors.js";
import type { Quine } from "./quine.js";
import { reconcile } from "./project-skills.js";
import { REGISTRY, type AgentChange } from "./settings.js";

/**
 * API der Agenten (Entscheidung 0036, Baustein A): Standards (`/api/agent-defaults`) und Agenten je Projekt
 * (`/api/projects/:id/agents`). Rechte: Standards nur admin; je Projekt vorerst admin (mit #63/#287 `agents.configure`, siehe roles.ts).
 * Felder, die die Fähigkeiten des Plugins nicht abdecken (`capabilities`), werden ignoriert und in `ignored` gemeldet.
 */

const defaultsBody = z.object({ defaults: z.record(defaultEntrySchema.partial().strict()) }).strict();
const projectListBody = z.object({ agents: z.array(projectAgentSchema).max(AGENT_ROLE_IDS.length * 10) }).strict();
const addBody = z.object({
  agent: projectAgentSchema.optional(),
  copyFrom: z.object({ projectId: z.string().min(1).max(100), agentId: z.string().min(1).max(40) }).strict().optional(),
  /** Neue Kennung der Kopie (sonst die der Vorlage, bei Kollision mit Zähler) */
  id: z.string().optional(),
}).strict().refine((b) => (b.agent === undefined) !== (b.copyFrom === undefined), "Entweder agent oder copyFrom angeben");
const resetBody = z.object({ fields: z.array(z.enum(FIELD_NAMES as [AgentField, ...AgentField[]])).min(1) }).strict();

type Ignored = { agentId: string; field: AgentField; reason: string }[];

export function mountAgents(api: Hono, quine: Quine, actorOf: (c: Context) => Actor): void {
  const { storage, agents, plugins, settings } = quine;

  const requireProject = async (id: string): Promise<void> => {
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
  };
  const reviewEnabled = (projectId: string): boolean => {
    const def = REGISTRY.find((e) => e.key === "review.agent");
    return def !== undefined && def.type === "choice" ? settings.resolve(def, projectId).value !== "off" : true;
  };

  /** Entfernt Felder, die das Plugin nicht kann (Plugin = das wirksame: Eintrag, sonst Standard der Rolle) */
  const sanitize = (entries: ProjectAgent[]): { entries: ProjectAgent[]; ignored: Ignored } => {
    const defaults = agents.getDefaults();
    const ignored: Ignored = [];
    const out = entries.map((entry) => {
      const plugin = entry.plugin ?? defaults[entry.role].plugin;
      const bad = unsupportedFields(entry, plugins.capabilitiesOf(plugin));
      if (bad.length === 0) return entry;
      const copy: Record<string, unknown> = { ...entry };
      for (const b of bad) {
        delete copy[b.field];
        ignored.push({ agentId: entry.id, field: b.field, reason: b.reason });
      }
      return copy as unknown as ProjectAgent;
    });
    return { entries: out, ignored };
  };

  const view = async (projectId: string) => {
    const own = await agents.projectAgents(projectId);
    const list = await agents.effective(projectId);
    // Abgleich je Projekt: Stand des zuletzt gelaufenen Jobs im Standard-Branch (vom Worker gemeldet), nicht live
    const seen = await quine.projectSkills.get(projectId);
    return {
      projectId,
      /** true: das Projekt hat keine eigene Liste, es gelten die Standards */
      inherited: own === undefined,
      agents: list.map((a) => ({ ...a, skillsCheck: seen ? { ...reconcile(a.skills, seen.names), known: true, checkedAt: seen.checkedAt } : { available: [], missing: [], known: false } })),
      skillSources: { paths: seen?.paths ?? [], names: seen?.names ?? [] },
      defaults: agents.getDefaults(),
      problems: checkLimits(list, { reviewEnabled: reviewEnabled(projectId) }),
    };
  };

  /** Eigene Liste des Projekts; ohne Datei die aus den Standards abgeleitete */
  const ownList = async (projectId: string): Promise<ProjectAgent[]> => {
    const own = await agents.projectAgents(projectId);
    return own ?? (await agents.effective(projectId)).map((a) => ({ id: a.id, role: a.role }));
  };

  const save = async (c: Context, projectId: string, next: ProjectAgent[], before: ProjectAgent[], ignored: Ignored) => {
    const defaults = agents.getDefaults();
    const resolved: ResolvedAgent[] = next.map((e) => resolveAgent(defaults, e));
    for (const a of resolved) {
      const { hash: _hash, overridden: _overridden, ...plain } = a;
      agentSchema.parse(plain);
    }
    const problems = checkLimits(resolved, { reviewEnabled: reviewEnabled(projectId) });
    if (problems.length > 0) throw new ApiError(400, "invalid_agents", problems.join("; "));
    await agents.setProjectAgents(projectId, next);
    const changes: AgentChange[] = [];
    // Texte nur ohne Zugangsdaten-Muster (alte Prompts aus der Migration könnten welche enthalten): sonst nur die Länge
    const safe = (v: string): string | undefined => (hasTokenPattern(v) ? undefined : v);
    for (const e of next) {
      const old = before.find((b) => b.id === e.id);
      for (const field of FIELD_NAMES) {
        const o = old?.[field];
        const n = e[field];
        if (o === n) continue;
        const o1 = safe(o === undefined ? "" : String(o));
        const n1 = n === undefined ? undefined : safe(String(n));
        changes.push({
          agentId: e.id,
          action: n === undefined ? "reset" : "set",
          field,
          ...(o1 === undefined ? {} : { old: o1 }),
          ...(n1 === undefined ? {} : { new: n1 }),
          ...(field === "prompt" && typeof n === "string" ? { promptLength: n.length } : {}),
        });
      }
    }
    for (const b of before) if (!next.some((e) => e.id === b.id)) changes.push({ agentId: b.id, action: "reset" });
    await settings.recordAgentChanges(projectId, changes, actorOf(c));
    return { ...(await view(projectId)), ignored };
  };

  api.get("/agent-defaults", (c) => c.json({ defaults: agents.getDefaults(), roles: AGENT_ROLE_IDS }));
  api.put("/agent-defaults", async (c) => {
    const text = await c.req.text();
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ApiError(400, "invalid_json", "Anfrage ist kein gültiges JSON");
    }
    const body = defaultsBody.parse(raw);
    const unknown = Object.keys(body.defaults).filter((r) => !(AGENT_ROLE_IDS as readonly string[]).includes(r));
    if (unknown.length > 0) throw new ApiError(400, "invalid_agents", `Unbekannte Rolle: ${unknown.join(", ")}`);
    const ignored: Ignored = [];
    const clean: Partial<Record<AgentRoleId, Partial<AgentDefault>>> = {};
    for (const [role, fields] of Object.entries(body.defaults) as [AgentRoleId, Partial<AgentDefault>][]) {
      const plugin = fields.plugin ?? agents.getDefaults()[role].plugin;
      const bad = unsupportedFields(fields, plugins.capabilitiesOf(plugin));
      const copy: Record<string, unknown> = { ...fields };
      for (const b of bad) {
        delete copy[b.field];
        ignored.push({ agentId: role, field: b.field, reason: b.reason });
      }
      clean[role] = copy as Partial<AgentDefault>;
    }
    const saved = await agents.setDefaults(clean);
    quine.log.info("Agenten-Standards geändert", { by: actorOf(c).id, roles: Object.keys(clean) });
    return c.json({ defaults: saved, roles: AGENT_ROLE_IDS, ignored });
  });

  api.get("/projects/:id/agents", async (c) => {
    await requireProject(c.req.param("id"));
    return c.json(await view(c.req.param("id")));
  });

  // Verlauf eines Agenten (gekürzte Texte), neueste zuerst; gleiches Recht wie die Liste der Agenten
  api.get("/projects/:id/agents/:agentId/history", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const agentId = c.req.param("agentId");
    const raw = c.req.query("limit");
    const limit = raw === undefined ? 50 : Math.min(200, Math.max(1, Math.floor(Number(raw)) || 50));
    const entries = (await settings.agentHistoryOf(id, agentId)).slice(0, limit).map(({ key: _key, ...e }) => e);
    return c.json({ projectId: id, agentId, entries });
  });

  api.put("/projects/:id/agents", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const body = await parse(c, projectListBody);
    const { entries, ignored } = sanitize(body.agents);
    return c.json(await save(c, id, entries, await ownList(id), ignored));
  });

  api.post("/projects/:id/agents", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const body = await parse(c, addBody);
    let entry: ProjectAgent;
    if (body.copyFrom) {
      await requireProject(body.copyFrom.projectId);
      const source = (await agents.effective(body.copyFrom.projectId)).find((a) => a.id === body.copyFrom?.agentId);
      if (!source) throw notFound("Agent", body.copyFrom.agentId);
      // Unabhängige Kopie: alle wirksamen Felder werden Überschreibungen (keine Verknüpfung zur Vorlage, auch nicht zum Standard)
      const fields = Object.fromEntries(FIELD_NAMES.map((f) => [f, source[f]]));
      entry = { ...fields, id: body.id ?? source.id, role: source.role } as ProjectAgent;
    } else {
      entry = body.agent as ProjectAgent;
    }
    const current = await ownList(id);
    if (current.some((a) => a.id === entry.id)) {
      if (body.copyFrom === undefined) throw new ApiError(400, "invalid_agents", `Die Kennung ${entry.id} gibt es im Projekt schon`);
      let n = 2;
      while (current.some((a) => a.id === `${entry.id.slice(0, 36)}-${n}`)) n++;
      entry = { ...entry, id: `${entry.id.slice(0, 36)}-${n}` };
    }
    const { entries, ignored } = sanitize([entry]);
    return c.json(await save(c, id, [...current, ...entries], current, ignored), 201);
  });

  api.post("/projects/:id/agents/:agentId/reset", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const { fields } = await parse(c, resetBody);
    const current = await ownList(id);
    const target = current.find((a) => a.id === c.req.param("agentId"));
    if (!target) throw notFound("Agent", c.req.param("agentId"));
    const next = current.map((a) => {
      if (a !== target) return a;
      const copy: Record<string, unknown> = { ...a };
      for (const f of fields) delete copy[f];
      return copy as unknown as ProjectAgent;
    });
    return c.json(await save(c, id, next, current, []));
  });

  api.delete("/projects/:id/agents/:agentId", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const current = await ownList(id);
    if (!current.some((a) => a.id === c.req.param("agentId"))) throw notFound("Agent", c.req.param("agentId"));
    return c.json(await save(c, id, current.filter((a) => a.id !== c.req.param("agentId")), current, []));
  });
}

async function parse<S extends z.ZodTypeAny>(c: Context, schema: S): Promise<z.infer<S>> {
  const text = await c.req.text();
  if (text.trim() === "") throw new ApiError(400, "invalid_json", "Anfrage braucht einen JSON-Body");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new ApiError(400, "invalid_json", "Anfrage ist kein gültiges JSON");
  }
  return schema.parse(json) as z.infer<S>;
}
