import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Project, Task } from "@quine/plugin-sdk";
import { planResultSchema } from "../src/worker-service.js";
import { branchVars } from "../src/branch-names.js";
import { TicketKinds } from "../src/ticket-kind.js";
import { CapabilityCache, type TrackerCapabilities } from "../src/tracker-extensions.js";
import type { AuditInput } from "../src/audit-log.js";
import { tempDir } from "./helpers.js";

const ALL: TrackerCapabilities = { createIssue: true, subIssues: true, blockers: true, issueTypes: true, nativeStatus: true };
const project = { id: "p1", name: "Demo", repoUrl: "https://github.com/acme/widgets", trackerPlugin: "fake" } as unknown as Project;
const task = { id: "t1", projectId: "p1", title: "x", source: { kind: "tracker", externalId: "acme/widgets#4" } } as unknown as Task;

function setupKinds(opts: { enabled?: boolean; current?: (string | null)[]; types?: string[]; provider?: Record<string, unknown>; set?: () => Promise<void> } = {}) {
  const dir = tempDir();
  const audits: AuditInput[] = [];
  const warn = vi.fn();
  const current = [...(opts.current ?? [null, null])];
  const calls: string[] = [];
  const provider = opts.provider ?? {
    capabilities: async () => ALL,
    getIssueType: vi.fn(async () => current.shift() ?? current[0] ?? null),
    listIssueTypes: async () => (opts.types ?? ["Task", "Bug", "Feature"]).map((name) => ({ name })),
    setIssueType: vi.fn(async (id: string, name: string) => {
      calls.push(`${id} ${name}`);
      await opts.set?.();
    }),
  };
  const kinds = new TicketKinds({
    settings: { resolve: () => ({ value: opts.enabled ?? true }) } as never,
    trackers: { get: () => provider as never },
    projectOf: async () => project,
    audit: { record: async (i) => void audits.push(i) },
    cache: new CapabilityCache(),
    dataDir: dir,
    now: () => new Date("2026-12-12T10:00:00Z"),
    log: { debug() {}, info() {}, warn, error() {} },
  });
  return { kinds, dir, audits, warn, calls, provider };
}

describe("TicketKinds.afterPlan", () => {
  it("Plan mit kind ⇒ Typ gesetzt (ohne Groß-/Kleinschreibung), Audit ticket.set-type mit Akteur system", async () => {
    const h = setupKinds();
    await h.kinds.afterPlan(task, { kind: "bug", kindReason: "Fehler im Verhalten" });
    expect(h.calls).toEqual(["acme/widgets#4 Bug"]);
    expect(h.audits).toHaveLength(1);
    expect(h.audits[0]).toMatchObject({ action: "ticket.set-type", result: "ok", actor: { kind: "system", id: "system" } });
    expect(await h.kinds.kindOf("t1")).toBe("Bug");
    expect(JSON.parse(readFileSync(join(h.dir, "ticket-kinds.json"), "utf8"))).toMatchObject({ version: 1, tasks: { t1: { kind: "Bug", source: "quine", attempted: true } } });
  });

  it("Ticket mit Typ ⇒ nichts gesetzt, Typ nur gemerkt", async () => {
    const h = setupKinds({ current: ["Feature"] });
    await h.kinds.afterPlan(task, { kind: "bug" });
    expect(h.calls).toEqual([]);
    expect(h.audits).toEqual([]);
    expect(await h.kinds.kindOf("t1")).toBe("Feature");
    expect((await h.kinds.entryOf("t1"))?.source).toBe("tracker");
  });

  it("Typ erscheint zwischen Lesen und Setzen ⇒ nicht überschrieben", async () => {
    const h = setupKinds({ current: [null, "Task"] });
    await h.kinds.afterPlan(task, { kind: "bug" });
    expect(h.calls).toEqual([]);
    expect(await h.kinds.kindOf("t1")).toBe("Task");
  });

  it("unbekannter Typ ⇒ nichts gesetzt, Vermerk", async () => {
    const h = setupKinds({ types: ["Task"] });
    await h.kinds.afterPlan(task, { kind: "epic" });
    expect(h.calls).toEqual([]);
    expect(await h.kinds.kindOf("t1")).toBeUndefined();
    expect((await h.kinds.entryOf("t1"))?.note).toMatch(/Kein passender Ticket-Typ/);
    expect(h.warn).not.toHaveBeenCalled();
  });

  it("Plugin ohne Methoden ⇒ kein Fehler", async () => {
    const h = setupKinds({ provider: { id: "bare" } });
    await expect(h.kinds.afterPlan(task, { kind: "bug" })).resolves.toBeUndefined();
    expect(h.warn).not.toHaveBeenCalled();
  });

  it("Fehler 403/404/422 beim Setzen ⇒ nur Log, nie geworfen", async () => {
    for (const status of [403, 404, 422]) {
      const h = setupKinds({ set: async () => Promise.reject(Object.assign(new Error(`HTTP ${status}`), { status })) });
      await expect(h.kinds.afterPlan(task, { kind: "bug" })).resolves.toBeUndefined();
      expect(h.warn).toHaveBeenCalled();
      expect(h.audits[0]).toMatchObject({ result: "failed", status });
    }
  });

  it("Einstellung aus ⇒ nichts gesetzt, ein vorhandener Typ wird aber gelesen und gemerkt", async () => {
    const h = setupKinds({ enabled: false });
    await h.kinds.afterPlan(task, { kind: "bug" });
    expect(h.calls).toEqual([]);
    expect(h.audits).toEqual([]);
    expect(await h.kinds.kindOf("t1")).toBeUndefined();
    const human = setupKinds({ enabled: false, current: ["Bug"] });
    await human.kinds.afterPlan(task, {});
    expect(human.calls).toEqual([]);
    expect(await human.kinds.kindOf("t1")).toBe("Bug");
    expect((await human.kinds.entryOf("t1"))?.source).toBe("tracker");
  });

  it("Aufgabe ohne Tracker-Ticket oder Plan ohne kind ⇒ nichts, Versuch nicht verbraucht", async () => {
    const h = setupKinds();
    await h.kinds.afterPlan({ ...task, source: { kind: "chat" } } as Task, { kind: "bug" });
    await h.kinds.afterPlan(task, {});
    expect(h.calls).toEqual([]);
    await h.kinds.afterPlan(task, { kind: "task" });
    expect(h.calls).toEqual(["acme/widgets#4 Task"]);
  });

  it("zweiter Plan derselben Aufgabe ⇒ kein zweiter Versuch (auch nach Neustart)", async () => {
    const h = setupKinds({ types: ["Task"] });
    await h.kinds.afterPlan(task, { kind: "task" });
    await h.kinds.afterPlan(task, { kind: "task" });
    expect(h.calls).toHaveLength(1);
    const again = new TicketKinds({ ...(h.kinds as unknown as { deps: ConstructorParameters<typeof TicketKinds>[0] }).deps });
    await again.afterPlan(task, { kind: "task" });
    expect(h.calls).toHaveLength(1);
  });
});

describe("planResultSchema: kind", () => {
  const base = { summary: "s" };
  it("nimmt kind und kindReason an", () => {
    expect(planResultSchema.parse({ ...base, kind: " bug ", kindReason: "weil" })).toMatchObject({ kind: "bug", kindReason: "weil" });
    expect(planResultSchema.parse(base).kind).toBeUndefined();
  });
  it("lehnt Übergroßes ab", () => {
    expect(planResultSchema.safeParse({ ...base, kind: "x".repeat(51) }).success).toBe(false);
    expect(planResultSchema.safeParse({ ...base, kindReason: "x".repeat(301) }).success).toBe(false);
  });
});

describe("branchVars: kind", () => {
  it("leer ohne Typ, sonst der Typ", () => {
    expect(branchVars(task, project).kind).toBe("");
    expect(branchVars(task, project, "Bug").kind).toBe("Bug");
  });
});
