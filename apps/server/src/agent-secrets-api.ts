import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { AgentSecretError, checkRefreshedValue, isRotating, normalizeValue } from "./agent-secrets.js";
import { ApiError, notFound } from "./errors.js";
import { parse, translate } from "./mcp-api.js";
import type { Quine } from "./quine.js";
import { AGENTS_SCOPE, VaultError } from "./secrets-vault.js";

/**
 * API der Zugangsdaten der Coding-Agenten (Entscheidung 0048, Baustein A). Rechte: nur Admin (`settings.manage`, siehe roles.ts).
 * Namen nur aus `permissions.secrets` der geladenen Agent-Plugins. Werte lassen sich nie lesen; Antworten, Logs, Audit und
 * Fehlermeldungen enthalten sie nicht, auch nicht als Länge oder Prüfsumme.
 */

const valueBody = z.object({ value: z.string().min(1).max(32_768) }).strict();
const refreshBody = z.object({ name: z.string().min(1).max(60), value: z.string().min(1).max(65_536), version: z.number().int().min(1) }).strict();

export interface AgentSecretsApiHelpers {
  annotate: (c: Context, note: { action?: string; projectId?: string; target?: { type: string; id: string }; detail?: string }) => void;
}

export function mountAgentSecrets(api: Hono, quine: Quine, actorOf: (c: Context) => Actor, helpers: AgentSecretsApiHelpers): void {
  const { vault, agentSecrets, storage } = quine;

  const requireProject = async (id: string): Promise<void> => {
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
  };
  const requireName = (name: string): void => {
    if (!agentSecrets.isDeclared(name)) throw new ApiError(404, "agent_secret_unknown", "Dieser Name gehört zu keinem geladenen Agent-Plugin");
  };
  const requireKey = (): void => {
    if (!vault.available()) throw new ApiError(503, "secrets_unavailable", "Kein gültiger QUINE_SECRETS_KEY gesetzt: Zugangsdaten lassen sich nicht ändern");
  };
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      return translate(error);
    }
  };

  api.get("/agent-secrets", async (c) =>
    guard(async () => {
      const projectId = c.req.query("projectId");
      if (projectId !== undefined) await requireProject(projectId);
      const metas = await vault.listAgentSecrets();
      return c.json({
        /** false: kein gültiger QUINE_SECRETS_KEY, Zugangsdaten lassen sich nicht setzen */
        available: vault.available(),
        /** Einstellung agentSecrets.enabled: erst dann gibt der Server beim Claim etwas aus */
        enabled: agentSecrets.isEnabled(),
        secrets: agentSecrets.declaredNames().map((d) => {
          const global = metas.find((m) => m.scope === AGENTS_SCOPE && m.name === d.name);
          const overrides = metas.filter((m) => m.scope !== AGENTS_SCOPE && m.name === d.name);
          const own = projectId === undefined ? undefined : overrides.find((m) => m.scope === projectId);
          const env = agentSecrets.envState(d.name);
          const source = own ? "project" : global ? "global" : env === "set" ? "env" : "none";
          return {
            name: d.name,
            plugins: d.plugins,
            rotating: d.rotating,
            /** Quelle der gültigen Angabe: project (nur mit ?projectId=), global, env (.env laut Meldung des Workers) oder none */
            source,
            env,
            global: global ? { updatedBy: global.updatedBy, updatedAt: global.updatedAt } : null,
            overrides: overrides.map((m) => ({ projectId: m.scope, updatedBy: m.updatedBy, updatedAt: m.updatedAt })),
          };
        }),
      });
    }),
  );

  /** Setzt oder löscht einen Wert; `scope` ist `agents` oder die Projekt-ID */
  const write = (kind: "set" | "delete") => async (c: Context): Promise<Response> => {
    const name = c.req.param("name") ?? "";
    const projectId = c.req.param("id");
    const scope = projectId ?? AGENTS_SCOPE;
    // Audit zuerst: Der Body (mit dem Wert) kommt nie in die Beschreibung
    helpers.annotate(c, {
      action: `agent_secret.${kind}`,
      target: { type: "agent-secret", id: `${projectId ?? "global"}/${name}`.slice(0, 200) },
      detail: projectId === undefined ? "Bereich global" : "Bereich Projekt",
      ...(projectId === undefined ? {} : { projectId }),
    });
    return guard(async () => {
      if (projectId !== undefined) await requireProject(projectId);
      requireName(name);
      requireKey();
      if (kind === "set") {
        const body = await parse(c, valueBody);
        const value = normalizeValue(body.value);
        if (isRotating(name)) {
          const known = quine.secrets().filter((v) => !agentSecrets.isMasked(v));
          const check = checkRefreshedValue(value, known);
          if (!check.ok) throw new ApiError(400, "agent_secret_invalid", check.code === "known_secret" ? "Der Wert enthält ein bekanntes Secret des Servers" : "Erwartet wird der Inhalt von auth.json (JSON mit tokens.access_token und tokens.refresh_token)");
        }
        await vault.set(scope, name, value, actorOf(c).id);
        quine.log.info("Zugangsdaten des Agenten gesetzt", { name, scope: projectId === undefined ? "global" : "projekt", by: actorOf(c).id });
      } else {
        await vault.delete(scope, name);
        quine.log.info("Zugangsdaten des Agenten gelöscht", { name, scope: projectId === undefined ? "global" : "projekt", by: actorOf(c).id });
      }
      agentSecrets.invalidate(scope, name);
      const meta = (await vault.listAgentSecrets()).find((m) => m.scope === scope && m.name === name);
      return kind === "set" && meta ? c.json({ name, scope: projectId === undefined ? "global" : "project", updatedBy: meta.updatedBy, updatedAt: meta.updatedAt }) : c.body(null, 204);
    });
  };
  /**
   * „Anmeldung testen“: prüft nur die Form des gültigen Tresorwerts (Rangfolge Projekt, agents). Kein Aufruf beim Anbieter, kein Lauf,
   * keine Quota. Die Antwort enthält nie den Wert, seine Länge oder eine Prüfsumme: `mode` ist `format` (Tresorwert geprüft), `env`
   * (Wert aus `.env`, vom Server nicht prüfbar) oder `none` (nichts gesetzt).
   */
  const test = async (c: Context): Promise<Response> => {
    const name = c.req.param("name") ?? "";
    const projectId = c.req.param("id");
    helpers.annotate(c, {
      action: "agent_secret.test",
      target: { type: "agent-secret", id: `${projectId ?? "global"}/${name}`.slice(0, 200) },
      detail: projectId === undefined ? "Bereich global" : "Bereich Projekt",
      ...(projectId === undefined ? {} : { projectId }),
    });
    return guard(async () => {
      if (projectId !== undefined) await requireProject(projectId);
      requireName(name);
      requireKey();
      c.header("Cache-Control", "no-store");
      let found: { value: string } | undefined;
      for (const scope of projectId === undefined ? [AGENTS_SCOPE] : [projectId, AGENTS_SCOPE]) {
        const hit = await vault.resolveWithVersion(scope, name);
        if (hit !== undefined && hit.value.trim() !== "") {
          found = hit;
          break;
        }
      }
      if (found === undefined) return c.json({ ok: false, mode: agentSecrets.envState(name) === "set" ? "env" : "none" });
      const known = quine.secrets().filter((v) => !agentSecrets.isMasked(v));
      const ok = isRotating(name) ? checkRefreshedValue(found.value, known).ok : !/\s/.test(found.value);
      return c.json({ ok, mode: "format" });
    });
  };
  api.post("/agent-secrets/:name/test", test);
  api.post("/projects/:id/agent-secrets/:name/test", test);

  api.put("/agent-secrets/:name", write("set"));
  api.delete("/agent-secrets/:name", write("delete"));
  api.put("/projects/:id/agent-secrets/:name", write("set"));
  api.delete("/projects/:id/agent-secrets/:name", write("delete"));
}

/** Worker-Route: Rückgabe eines erneuerten Werts (Worker-Token plus Sperr-Token des Jobs) */
export function mountAgentSecretsWorker(api: Hono, quine: Quine, readBody: <S extends z.ZodTypeAny>(c: Context, schema: S) => Promise<z.infer<S>>): void {
  api.post("/jobs/:id/agent-secret", async (c) => {
    const lockToken = c.req.header("x-quine-lock-token")?.trim();
    if (!lockToken) throw new ApiError(400, "missing_headers", "Der Header X-Quine-Lock-Token ist Pflicht");
    const jobId = c.req.param("id");
    await quine.worker.verifyJob(jobId, lockToken);
    const body = await readBody(c, refreshBody);
    c.header("Cache-Control", "no-store");
    const audit = async (outcome: { status: string; scope?: string; projectId?: string }): Promise<void> => {
      await quine.audit.record({
        actor: { kind: "system", id: "system", name: "worker" },
        action: "agent_secret.refresh",
        ...(outcome.projectId === undefined ? {} : { projectId: outcome.projectId }),
        target: { type: "agent-secret", id: `${outcome.scope === "project" ? "project" : "global"}/${body.name}`.slice(0, 200) },
        result: outcome.status === "rejected" ? "failed" : "ok",
        detail: `Job ${jobId}, Bereich ${outcome.scope === "project" ? "Projekt" : "global"}, Ergebnis ${outcome.status}`,
      });
    };
    let outcome;
    try {
      outcome = await quine.agentSecrets.accept({ jobId, name: body.name, value: body.value, version: body.version, actor: `job:${jobId}` });
    } catch (error) {
      if (error instanceof AgentSecretError) throw new ApiError(error.status, error.code, error.message);
      if (error instanceof VaultError) translate(error);
      throw error;
    }
    await audit(outcome);
    quine.log.info("Zugangsdaten des Agenten: Rückgabe", { name: body.name, jobId, result: outcome.status });
    if (outcome.status === "applied") return c.json({ applied: true, version: outcome.version });
    if (outcome.status === "rejected") throw new ApiError(400, "agent_secret_invalid", "Der zurückgegebene Wert wurde abgelehnt; der alte Wert bleibt");
    return c.json({ applied: false, reason: outcome.status });
  });
}
