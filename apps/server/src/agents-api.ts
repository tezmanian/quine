import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { AGENT_ROLE_IDS, FIELD_NAMES, isSubagentRole, agentSchema, hasTokenPattern, checkLimits, defaultEntrySchema, projectAgentSchema, resolveAgent, unsupportedFields, type AgentDefault, type AgentField, type AgentRoleId, type ProjectAgent, type ResolvedAgent } from "./agents.js";
import { ApiError, notFound } from "./errors.js";
import type { Quine } from "./quine.js";
import { reconcile, reconcileItems } from "./project-skills.js";
import { USAGE_WINDOW_DAYS, aggregateByAgent, attribute, lastModelOf, windowStart } from "./run-usage.js";
import { REGISTRY, type AgentChange } from "./settings.js";

/**
 * API der Agenten (Entscheidung 0036, Baustein A): Standards (`/api/agent-defaults`) und Agenten je Projekt
 * (`/api/projects/:id/agents`). Rechte: Standards nur admin; je Projekt vorerst admin (mit #63/#287 `agents.configure`, siehe roles.ts).
 * Felder, die die Fähigkeiten des Plugins nicht abdecken (`capabilities`), werden ignoriert und in `ignored` gemeldet.
 */

const GEMINI_SETTING = "agents.gemini.enabled";
const GEMINI_PLUGIN = "gemini";
const GEMINI_OFF = "Der Agent Gemini ist ausgeschaltet (Einstellung agents.gemini.enabled)";

const defaultsBody = z.object({ defaults: z.record(defaultEntrySchema.partial().strict()), version: z.string().max(200).optional() }).strict();
const projectListBody = z.object({ agents: z.array(projectAgentSchema).max(AGENT_ROLE_IDS.length * 10), version: z.string().max(200).optional() }).strict();
const addBody = z.object({
  agent: projectAgentSchema.optional(),
  copyFrom: z.object({ projectId: z.string().min(1).max(100), agentId: z.string().min(1).max(40) }).strict().optional(),
  /** Neue Kennung der Kopie (sonst die der Vorlage, bei Kollision mit Zähler) */
  id: z.string().optional(),
}).strict().refine((b) => (b.agent === undefined) !== (b.copyFrom === undefined), "Entweder agent oder copyFrom angeben");
const resetBody = z.object({ fields: z.array(z.enum(FIELD_NAMES as [AgentField, ...AgentField[]])).min(1) }).strict();

/** JSON mit sortierten Schlüsseln (stabil, unabhängig von der Reihenfolge der Felder) */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** Version einer Liste: SHA-256 über die kanonische JSON-Form, hex, 16 Zeichen (nicht der `hash` je Agent) */
export function versionOf(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex").slice(0, 16);
}

/** Version eines Projekts ohne eigene Liste (erbt die Standards) */
const INHERITED_VERSION = "inherited";
const projectVersion = (own: ProjectAgent[] | undefined): string => (own === undefined ? INHERITED_VERSION : versionOf(own));

/**
 * Prüft die Version der Anfrage (`If-Match`, mit/ohne Anführungszeichen, `W/` erlaubt, `*` = beliebig; oder `version` im Body)
 * gegen die aktuelle. Fehlt beides, wird nicht geprüft (Skripte, letzter Schreiber gewinnt).
 */
function checkVersion(c: Context, bodyVersion: string | undefined, current: string): void {
  const header = c.req.header("if-match");
  let fromHeader: string | undefined;
  if (header !== undefined && header.trim() !== "") {
    const v = header.trim().replace(/^W\//, "");
    fromHeader = v === "*" ? "*" : v.replace(/^"(.*)"$/, "$1");
  }
  if (fromHeader !== undefined && bodyVersion !== undefined && fromHeader !== "*" && fromHeader !== bodyVersion) {
    throw new ApiError(400, "invalid_agents", "If-Match und version im Body widersprechen sich");
  }
  const wanted = fromHeader === "*" ? bodyVersion : (fromHeader ?? bodyVersion);
  if (wanted === undefined) return;
  if (wanted !== current) throw new ApiError(409, "agents_changed", "Die Agentenliste wurde inzwischen geändert. Bitte neu laden und die Änderung wiederholen.");
}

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

  /** Agent Gemini angeboten (`agents.gemini.enabled`, global, Standard aus)? */
  const geminiEnabled = (): boolean => {
    const def = REGISTRY.find((e) => e.key === GEMINI_SETTING);
    return def !== undefined && def.type === "bool" ? settings.resolve(def).value : false;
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

  /** Sperre je Schlüssel (Promise-Kette): Prüfung der Version und Schreiben laufen nie gleichzeitig; wird auch bei Fehlern frei */
  const locks = new Map<string, Promise<unknown>>();
  const withLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
    const tail = run.catch(() => undefined);
    locks.set(key, tail);
    void tail.then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    return run;
  };

  const view = async (projectId: string) => {
    const own = await agents.projectAgents(projectId);
    const list = await agents.effective(projectId);
    // Abgleich je Projekt: Stand des zuletzt gelaufenen Jobs im Standard-Branch (vom Worker gemeldet), nicht live
    const seen = await quine.projectSkills.get(projectId);
    // Die Sammlung wird live befragt (Baustein D)
    const collection = await quine.skillStore.currentStands();
    // Kosten je Agent der letzten USAGE_WINDOW_DAYS Tage (0035/0036); ohne Läufe im Zeitraum kein `usage`
    const runAgents = quine.runAgents.entries();
    const window = { from: windowStart(quine.now(), USAGE_WINDOW_DAYS) };
    const attributed = attribute(await quine.runUsage.list({ projectId }), (id) => runAgents[id]);
    const usage = aggregateByAgent(attributed, window);
    const usageOf = (a: { id: string; role: string }) => {
      const u = usage.byAgent.find((x) => x.agentId === a.id && x.role === a.role);
      const last = lastModelOf(attributed.filter((r) => r.agentId === a.id && r.role === a.role), window);
      return u === undefined ? {} : {
        ...(last === undefined ? {} : { lastModel: last.model, lastModelAt: last.at }), usage: { runs: u.runs, tokens: u.tokens, ...(u.costUsd === undefined ? {} : { costUsd: u.costUsd }), incomplete: u.incomplete, ...(u.overridden === undefined ? {} : { overridden: u.overridden }) } };
    };
    return {
      projectId,
      /** Version der eigenen Liste (auch als ETag); `If-Match` bzw. `version` beim Speichern */
      version: projectVersion(own),
      /** true: das Projekt hat keine eigene Liste, es gelten die Standards */
      inherited: own === undefined,
      agents: list.map((a) => ({ ...a, ...usageOf(a), skillsCheck: { ...(seen ? { ...reconcile(a.skills, seen.names), known: true, checkedAt: seen.checkedAt } : { available: [], missing: [], known: false }), items: reconcileItems(a.skills, seen?.names ?? [], collection) } })),
      skillSources: { paths: seen?.paths ?? [], names: seen?.names ?? [], collection: Object.keys(collection).sort() },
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
    // Gemini nur bei eingeschalteter Einstellung; bereits gespeicherte Agenten mit gemini bleiben unverändert erlaubt
    if (!geminiEnabled()) {
      const wasGemini = new Set(before.filter((b) => resolveAgent(defaults, b).plugin === GEMINI_PLUGIN).map((b) => b.id));
      if (resolved.some((a) => a.plugin === GEMINI_PLUGIN && !wasGemini.has(a.id))) throw new ApiError(400, "invalid_agents", GEMINI_OFF);
    }
    const problems = checkLimits(resolved, { reviewEnabled: reviewEnabled(projectId) });
    if (problems.length > 0) throw new ApiError(400, "invalid_agents", problems.join("; "));
    // MCP-Server (Entscheidung 0037): eigene Zuordnungen müssen im Projekt existieren
    if (next.some((e) => (e.mcpServers?.length ?? 0) > 0)) {
      const known = new Set((await quine.mcp.list(projectId)).map((s) => s.id));
      const unknown = [...new Set(next.flatMap((e) => (e.mcpServers ?? []).filter((id) => !known.has(id))))];
      if (unknown.length > 0) throw new ApiError(400, "invalid_agents", `Unbekannte MCP-Server im Projekt: ${unknown.join(", ")}`);
    }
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

  const defaultsView = async (extra: object = {}) => {
    const defaults = agents.getDefaults();
    // „zuletzt genutztes Modell“ je Rolle über alle Projekte (Fenster USAGE_WINDOW_DAYS)
    const runAgents = quine.runAgents.entries();
    const attributed = attribute(await quine.runUsage.list(), (id) => runAgents[id]);
    const window = { from: windowStart(quine.now(), USAGE_WINDOW_DAYS) };
    const lastModels: Record<string, { model: string; at: string }> = {};
    for (const role of AGENT_ROLE_IDS) {
      const last = lastModelOf(attributed.filter((r) => r.role === role && r.agentId !== undefined), window);
      if (last !== undefined) lastModels[role] = last;
    }
    return { defaults, roles: AGENT_ROLE_IDS, version: versionOf(defaults), lastModels, ...extra };
  };
  const etag = (c: Context, version: string): void => c.header("ETag", `"${version}"`);

  api.get("/agent-defaults", async (c) => {
    const body = await defaultsView();
    etag(c, body.version);
    return c.json(body);
  });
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
      if (fields.plugin === GEMINI_PLUGIN && agents.getDefaults()[role].plugin !== GEMINI_PLUGIN && !geminiEnabled()) throw new ApiError(400, "invalid_agents", GEMINI_OFF);
      if (fields.subagents === "on" && !isSubagentRole(role)) throw new ApiError(400, "invalid_agents", `Rolle ${role}: Subagents sind für diese Rolle nicht erlaubt (nur Planer, Plan-Kritiker, Reviewer)`);
      const bad = unsupportedFields(fields, plugins.capabilitiesOf(plugin));
      const copy: Record<string, unknown> = { ...fields };
      for (const b of bad) {
        delete copy[b.field];
        ignored.push({ agentId: role, field: b.field, reason: b.reason });
      }
      clean[role] = copy as Partial<AgentDefault>;
    }
    await withLock("defaults", async () => {
      checkVersion(c, body.version, versionOf(agents.getDefaults()));
      await agents.setDefaults(clean);
    });
    quine.log.info("Agenten-Standards geändert", { by: actorOf(c).id, roles: Object.keys(clean) });
    const out = await defaultsView({ ignored });
    etag(c, out.version);
    return c.json(out);
  });

  api.get("/projects/:id/agents", async (c) => {
    await requireProject(c.req.param("id"));
    const out = await view(c.req.param("id"));
    etag(c, out.version);
    return c.json(out);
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
    const out = await withLock(id, async () => {
      checkVersion(c, body.version, projectVersion(await agents.projectAgents(id)));
      return await save(c, id, entries, await ownList(id), ignored);
    });
    etag(c, out.version);
    return c.json(out);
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
    const out = await withLock(id, async () => {
    const current = await ownList(id);
    if (current.some((a) => a.id === entry.id)) {
      if (body.copyFrom === undefined) throw new ApiError(400, "invalid_agents", `Die Kennung ${entry.id} gibt es im Projekt schon`);
      let n = 2;
      while (current.some((a) => a.id === `${entry.id.slice(0, 36)}-${n}`)) n++;
      entry = { ...entry, id: `${entry.id.slice(0, 36)}-${n}` };
    }
    const { entries, ignored } = sanitize([entry]);
    return await save(c, id, [...current, ...entries], current, ignored);
    });
    etag(c, out.version);
    return c.json(out, 201);
  });

  api.post("/projects/:id/agents/:agentId/reset", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const { fields } = await parse(c, resetBody);
    const out = await withLock(id, async () => {
    const current = await ownList(id);
    const target = current.find((a) => a.id === c.req.param("agentId"));
    if (!target) throw notFound("Agent", c.req.param("agentId"));
    const next = current.map((a) => {
      if (a !== target) return a;
      const copy: Record<string, unknown> = { ...a };
      for (const f of fields) delete copy[f];
      return copy as unknown as ProjectAgent;
    });
    return await save(c, id, next, current, []);
    });
    etag(c, out.version);
    return c.json(out);
  });

  api.delete("/projects/:id/agents/:agentId", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    const out = await withLock(id, async () => {
    const current = await ownList(id);
    if (!current.some((a) => a.id === c.req.param("agentId"))) throw notFound("Agent", c.req.param("agentId"));
    return await save(c, id, current.filter((a) => a.id !== c.req.param("agentId")), current, []);
    });
    etag(c, out.version);
    return c.json(out);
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
