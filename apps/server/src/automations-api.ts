import type { Context, Hono } from "hono";
import type { z } from "zod";
import type { Actor } from "./auth.js";
import { automationInputSchema, automationPatchSchema, shortCommand, type Automation } from "./automations.js";
import type { Quine } from "./quine.js";

/**
 * API der Automatisierungen (Entscheidung 0047, Baustein A). Lesen: Viewer; Anlegen, Ändern, Löschen und Auslösen von Hand verlangen
 * `project.configure` (wie die Projekteinstellungen, Annahme 7 der Entscheidung; Tabelle `ROUTE_RIGHTS` in `roles.ts`, die auch für
 * Token mit Höchstrolle gilt). Der Worker meldet das Ergebnis über den Job, nie über diese Routen. Audit-Einträge nennen Name, Typ und
 * Auslöser, nie die Ausgabe; der Befehl steht nur gekürzt und geschwärzt darin.
 */

export interface AutomationsMountHelpers {
  readBody: <S extends z.ZodTypeAny>(c: Context, schema: S) => Promise<z.infer<S>>;
  annotate: (c: Context, note: { projectId?: string; target?: { type: string; id: string }; detail?: string }) => void;
}

export function mountAutomations(api: Hono, quine: Quine, actorOf: (c: Context) => Actor, helpers: AutomationsMountHelpers): void {
  const { automations } = quine;
  const redact = (text: string): string => quine.evidence.redact(text);
  /** Antwort und Audit: der Befehl ist geschwärzt (Token-Muster und bekannte Secrets) */
  const present = (a: Automation): Automation => ({ ...a, command: redact(a.command) });
  const describe = (a: Pick<Automation, "name" | "type" | "trigger" | "command" | "enabled">): string =>
    `name=${shortCommand(a.name, redact, 60)}; type=${a.type}; trigger=${a.trigger.kind === "schedule" ? `schedule:${a.trigger.every}` : a.trigger.kind}; enabled=${a.enabled}; command=${shortCommand(a.command, redact)}`;

  api.get("/projects/:id/automations", async (c) => {
    const id = c.req.param("id");
    const list = await automations.list(id);
    return c.json({ enabled: automations.isEnabled(id), automations: list.map(present) });
  });
  api.post("/projects/:id/automations", async (c) => {
    const id = c.req.param("id");
    const input = await helpers.readBody(c, automationInputSchema);
    const created = await automations.create(id, input, actorOf(c).id);
    helpers.annotate(c, { projectId: id, target: { type: "automation", id: created.id }, detail: describe(created) });
    return c.json(present(created), 201);
  });
  api.patch("/projects/:id/automations/:aid", async (c) => {
    const id = c.req.param("id");
    const patch = await helpers.readBody(c, automationPatchSchema);
    const updated = await automations.update(id, c.req.param("aid"), patch);
    helpers.annotate(c, { projectId: id, target: { type: "automation", id: updated.id }, detail: `fields=${Object.keys(patch).join(",")}; ${describe(updated)}` });
    return c.json(present(updated));
  });
  api.delete("/projects/:id/automations/:aid", async (c) => {
    const id = c.req.param("id");
    const removed = await automations.remove(id, c.req.param("aid"));
    helpers.annotate(c, { projectId: id, target: { type: "automation", id: removed.id }, detail: describe(removed) });
    return c.body(null, 204);
  });
  api.post("/projects/:id/automations/:aid/run", async (c) => {
    const id = c.req.param("id");
    const automation = await automations.get(id, c.req.param("aid"));
    const started = await automations.requestRun(id, automation.id, actorOf(c).id);
    helpers.annotate(c, { projectId: id, target: { type: "automation", id: automation.id }, detail: describe(automation) });
    return c.json(started, 202);
  });
  api.get("/projects/:id/automations/:aid/runs", async (c) => c.json({ runs: await automations.runs(c.req.param("id"), c.req.param("aid")) }));
}
