import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Actor } from "./auth.js";
import { ApiError, notFound } from "./errors.js";
import { translate as translateVault } from "./mcp-api.js";
import { MAX_TARGETS_PER_PROJECT, NOTIFICATION_EVENTS, NotificationProblem } from "./notification-store.js";
import type { Quine } from "./quine.js";

/**
 * API der Benachrichtigungen: Ziele je Projekt (Ansehen: viewer, Ändern und Testen: maintainer), globale Vorlagen (admin).
 * Die Ziele enthalten nur Verweise `secret:<name>`, nie Werte; das Ergebnis des Testknopfs ist ein Code, nie ein Antworttext.
 * Die Markierung `internal` (localhost, privates Netz) setzt nur ein Admin.
 */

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

function translate(error: unknown): never {
  if (error instanceof NotificationProblem) {
    const status = error.code === "not_found" ? 404 : 400;
    throw new ApiError(status, `notification_${error.code}`, error.message, error.problems.length > 0 ? { problems: error.problems } : undefined);
  }
  return translateVault(error);
}

const templateBody = z.object({ templateId: z.string().min(1).max(40), id: z.string().min(1).max(40).optional() }).strict();

export function mountNotifications(api: Hono, quine: Quine, actorOf: (c: Context) => Actor): void {
  const { storage, notificationStore: store, notifications, access } = quine;
  const guard = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      return translate(error);
    }
  };
  const requireProject = async (id: string): Promise<void> => {
    if (!(await storage.projects.get(id))) throw notFound("Projekt", id);
  };
  /** `internal` hebt den Netzwerkschutz auf: nur Admins dürfen es setzen oder ändern */
  const checkInternal = (c: Context, wanted: unknown, before: boolean): void => {
    const want = wanted === true;
    if (want !== before && !access.can(actorOf(c), "settings.manage")) throw new ApiError(403, "forbidden", "Die Markierung „intern“ setzt nur ein Admin");
  };

  // ---- Vorlagen (global)
  api.get("/notification-templates", async (c) => c.json({ templates: await store.templates(), events: NOTIFICATION_EVENTS, emailConfigured: notifications.emailConfigured() }));
  api.put("/notification-templates/:tid", async (c) =>
    guard(async () => {
      const body = await parse(c, z.record(z.unknown()));
      const before = (await store.templates()).find((t) => t.id === c.req.param("tid"));
      checkInternal(c, body["internal"], before?.internal ?? false);
      const target = await store.putTemplate({ ...body, id: c.req.param("tid") });
      quine.log.info("Benachrichtigungs-Vorlage gespeichert", { template: target.id, by: actorOf(c).id });
      return c.json(target);
    }),
  );
  api.delete("/notification-templates/:tid", async (c) =>
    guard(async () => {
      await store.removeTemplate(c.req.param("tid"));
      return c.body(null, 204);
    }),
  );

  // ---- je Projekt
  api.get("/projects/:id/notifications", async (c) => {
    const id = c.req.param("id");
    await requireProject(id);
    return c.json({ projectId: id, targets: await store.list(id), limit: MAX_TARGETS_PER_PROJECT, events: NOTIFICATION_EVENTS, emailConfigured: notifications.emailConfigured() });
  });
  api.put("/projects/:id/notifications/:nid", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      await requireProject(id);
      const body = await parse(c, z.record(z.unknown()));
      const before = await store.get(id, c.req.param("nid"));
      checkInternal(c, body["internal"], before?.internal ?? false);
      const target = await store.put(id, { ...body, id: c.req.param("nid") });
      quine.log.info("Benachrichtigungsziel gespeichert", { projectId: id, target: target.id, kind: target.kind, enabled: target.enabled, by: actorOf(c).id });
      return c.json(target);
    }),
  );
  api.delete("/projects/:id/notifications/:nid", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      await requireProject(id);
      await store.remove(id, c.req.param("nid"));
      quine.log.info("Benachrichtigungsziel gelöscht", { projectId: id, target: c.req.param("nid"), by: actorOf(c).id });
      return c.body(null, 204);
    }),
  );
  api.post("/projects/:id/notifications/from-template", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      await requireProject(id);
      const body = await parse(c, templateBody);
      const template = (await store.templates()).find((t) => t.id === body.templateId);
      // Eine Vorlage mit Markierung „intern“ übernimmt nur ein Admin
      if (template) checkInternal(c, template.internal, false);
      const out = await store.adoptTemplate(id, body.templateId, body.id);
      quine.log.info("Benachrichtigungs-Vorlage übernommen", { projectId: id, target: out.target.id, template: body.templateId, by: actorOf(c).id });
      return c.json({ target: out.target, missingSecrets: out.missingSecrets }, 201);
    }),
  );
  api.post("/projects/:id/notifications/:nid/test", async (c) =>
    guard(async () => {
      const id = c.req.param("id");
      await requireProject(id);
      const target = await store.get(id, c.req.param("nid"));
      if (!target) throw notFound("Benachrichtigungsziel", c.req.param("nid"));
      const result = await notifications.test(id, target);
      quine.log.info("Testnachricht gesendet", { projectId: id, target: target.id, code: result.code, by: actorOf(c).id });
      return c.json({ ok: result.ok, code: result.code });
    }),
  );
}
