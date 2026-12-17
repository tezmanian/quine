import { describe, expect, it } from "vitest";
import type { AgentEvent, AgentTask, Plan, Workspace } from "@quine/plugin-sdk";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cloneOf, createStack, fakeSandbox, waitFor, type Stack } from "./stack.js";

const PLAN = JSON.stringify({ summary: "Plan", steps: ["a"], files: [], tests: [], risks: [] });
const SHA = "a".repeat(40);

/** Ausgabe der Befehle `bash -c` in der Reihenfolge der Scorecard: git rev-parse, Lint, Audit, git diff (Doku) */
function outputs(n: number, title = ""): { lines?: string[]; code?: number } {
  if (n === 1) return { lines: [SHA] };
  if (n === 2) return { lines: ["src/a.ts warning: x", "src/b.ts error TS1: y"], code: 1 };
  if (n === 3) return { lines: [JSON.stringify({ advisories: { "1": { id: 1, module_name: "lodash", severity: "high", title } } })], code: 1 };
  return { lines: ["apps/web/a.ts"] };
}

async function build(settings: Record<string, unknown>, opts: { ok?: boolean; fetch?: typeof fetch; checksEnforce?: boolean; auditTitle?: string } = {}) {
  let calls = 0;
  const s = await createStack({
    server: { maxAttempts: 1 },
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    agent: {
      script: async function* (task: AgentTask, ws: Workspace): AsyncGenerator<AgentEvent> {
        if (task.phase === "plan") {
          fakeSandbox().planFile = PLAN;
          yield { type: "done", ok: true, summary: "Plan geschrieben" };
          return;
        }
        mkdirSync(join(cloneOf(ws), "src"), { recursive: true });
        writeFileSync(join(cloneOf(ws), "src/a.ts"), "export const a = 1;\n");
        yield { type: "done", ok: opts.ok ?? true, summary: opts.ok === false ? "rot" : "Umgesetzt" };
      },
    },
    sandbox: { gitStatus: " M src/a.ts\0", checks: () => outputs(++calls, opts.auditTitle) },
  });
  const p = await s.project({ automation: "autopilot" });
  if (Object.keys(settings).length > 0) expect((await s.api("PATCH", `/api/projects/${p.id}/settings`, settings)).status).toBe(200);
  const t = await s.task(p.id, { title: "Bauen", body: "" });
  await s.start();
  await waitFor(async () => ["in-review", "failed"].includes((await s.getTask(t.id)).status), 30_000, "Aufgabe beendet");
  return { s, t, p, calls: () => calls };
}
const order = (s: Stack): string[] => s.requests.filter((r) => /\/(scorecard|fail|complete)$/.test(r.path)).map((r) => r.path.split("/").pop() as string).slice(1);

const ON = { "quality.scorecard": true, "quality.lint.command": "pnpm lint", "quality.bundle.paths": "dist/**" };

describe("Im Job: Qualitäts-Scorecard", () => {
  it("an: misst nach dem Bau, meldet vor complete; der Server hat die Rohwerte bewertet", async () => {
    const { s, t } = await build(ON);
    expect((await s.getTask(t.id)).status).toBe("in-review");
    expect(order(s)).toEqual(["scorecard", "complete"]);
    const req = s.requests.find((r) => r.path.endsWith("/scorecard"));
    expect(req?.status).toBe(200);
    expect(req?.headers["x-quine-lock-token"]).toBeTruthy();
    const view = (await s.api("GET", `/api/tasks/${t.id}`)).json as { quality?: { head: string; checks: { id: string; status: string; value?: number }[] } };
    expect(view.quality?.head).toBe(SHA);
    const ids = view.quality?.checks.map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(["lint", "audit", "docs"]));
    expect(view.quality?.checks.find((c) => c.id === "lint")?.value).toBe(2);
    expect(view.quality?.checks.find((c) => c.id === "docs")?.status).toBe("red");
  });

  it("Rohausgabe des Audit-Befehls geht geschwärzt an den Server; der Server parst sie", async () => {
    // Beispiel-Token nur zur Laufzeit zusammensetzen
    const token = ["gh", "p_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const { s, t } = await build({ ...ON, "quality.audit.format": "npm-audit" }, { auditTitle: token });
    const req = s.requests.find((r) => r.path.endsWith("/scorecard"));
    const body = JSON.stringify(req?.body);
    expect(body).toContain('"format":"npm-audit"');
    expect(body).toContain("lodash");
    expect(body).not.toContain(token);
    const view = (await s.api("GET", `/api/tasks/${t.id}`)).json as { quality?: { checks: { id: string; status: string; value?: number }[] } };
    expect(view.quality?.checks.find((c) => c.id === "audit")).toMatchObject({ value: 1 });
  });

  it("aus (Standard): kein Befehl, kein Aufruf", async () => {
    const { s, calls } = await build({});
    expect(s.calls("/scorecard")).toHaveLength(0);
    expect(calls()).toBe(0);
  });

  it("Lauf nicht erfolgreich (done ok=false): keine Scorecard", async () => {
    const { s } = await build(ON, { ok: false });
    expect(s.calls("/scorecard")).toHaveLength(0);
  });

  it("Server lehnt die Route ab (500 oder 404): Der Lauf scheitert nicht", async () => {
    for (const status of [500, 404]) {
      const reject: typeof fetch = async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
        if (url.pathname.endsWith("/scorecard")) return new Response(JSON.stringify({ error: { code: "x", message: "nein" } }), { status, headers: { "content-type": "application/json" } });
        return fetch(input, init);
      };
      const { s, t } = await build(ON, { fetch: reject });
      expect((await s.getTask(t.id)).status).toBe("in-review");
    }
  });
});
