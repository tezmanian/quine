import { describe, expect, it, vi } from "vitest";
import type { Project, Task, TaskStatus } from "@quine/plugin-sdk";
import type { AuditInput } from "../src/audit-log.js";
import { TicketStatusSync, nativeTargetFor, rankOf, type TicketStatusSyncDeps } from "../src/ticket-status-sync.js";
import { CapabilityCache, type NamedItem } from "../src/tracker-extensions.js";
import { silentLogger } from "../src/log.js";

const LIST: NamedItem[] = [
  { name: "Backlog", category: "backlog" },
  { name: "Todo", category: "todo" },
  { name: "In progress", category: "in_progress" },
  { name: "In review", category: "in_review" },
  { name: "Done", category: "done" },
  { name: "Not planned", category: "closed" },
  { name: "Duplicate", category: "closed" },
];
const project: Project = { id: "p1", name: "P", repoUrl: "https://github.com/acme/widgets", scmPlugin: "scm", trackerPlugin: "gh", automation: "autopilot", intakeLabel: "factory", maxParallelRuns: 2 };
const task = (over: Partial<Task> = {}): Task => ({ id: "t1", projectId: "p1", title: "T", body: "", source: { kind: "tracker", externalId: "acme/widgets#5" }, status: "planning", priority: 0, dependsOn: [], createdAt: "2026-12-12T10:00:00.000Z", updatedAt: "2026-12-12T10:00:00.000Z", ...over });

interface Opts {
  current?: NamedItem | undefined;
  nativeStatus?: boolean;
  enabled?: boolean;
  superseded?: boolean;
  task?: Task;
  statuses?: NamedItem[];
  setError?: Error;
  getError?: Error;
}
function setup(o: Opts = {}) {
  const calls: string[] = [];
  const audits: AuditInput[] = [];
  const log = { ...silentLogger, info: vi.fn(), debug: vi.fn(), warn: vi.fn() };
  const provider = {
    id: "gh",
    capabilities: vi.fn(async () => ({ createIssue: true, subIssues: true, blockers: true, issueTypes: true, nativeStatus: o.nativeStatus ?? true })),
    getNativeStatus: vi.fn(async (id: string) => {
      calls.push(`get ${id}`);
      if (o.getError) throw o.getError;
      return "current" in o ? o.current : { name: "Backlog", category: "backlog" };
    }),
    listNativeStatuses: vi.fn(async () => o.statuses ?? LIST),
    setNativeStatus: vi.fn(async (id: string, n: string) => {
      calls.push(`set ${id} ${n}`);
      if (o.setError) throw o.setError;
    }),
  };
  const deps: TicketStatusSyncDeps = {
    getTask: async () => o.task ?? task(),
    getProject: async () => project,
    enabled: () => o.enabled ?? true,
    trackers: { get: (n) => (n === "gh" ? provider : undefined) },
    audit: { record: async (i) => void audits.push(i) },
    cache: new CapabilityCache({ log }),
    isSuperseded: async () => o.superseded ?? false,
    log,
  };
  return { sync: new TicketStatusSync(deps), calls, audits, provider, log };
}
const sets = (calls: string[]) => calls.filter((c) => c.startsWith("set "));

describe("nativeTargetFor", () => {
  const table: [TaskStatus, string | undefined][] = [
    ["new", "Todo"], ["triage", "Todo"], ["waiting-for-info", "Todo"], ["planning", "Todo"], ["awaiting-approval", "Todo"],
    ["approved", "In progress"], ["queued", "In progress"], ["running", "In progress"],
    ["in-review", "In review"], ["done", "Done"],
    ["rejected", undefined], ["failed", undefined], ["cancelled", undefined],
  ];
  it.each(table)("%s ⇒ %s", (status, name) => {
    expect(nativeTargetFor(status)?.name).toBe(name);
  });
});

describe("rankOf", () => {
  it("Kategorie vor Name, Endstatus erkannt", () => {
    expect(rankOf({ name: "Anything", category: "done" })).toEqual({ rank: 4, terminal: true });
    expect(rankOf({ name: "Not planned" })).toEqual({ rank: 4, terminal: true });
    expect(rankOf({ name: "Duplicate", category: "closed" })?.terminal).toBe(true);
    expect(rankOf({ name: "Backlog", category: "backlog" })?.rank).toBe(0);
    expect(rankOf({ name: "Blocked" })).toBeUndefined();
  });
});

describe("TicketStatusSync", () => {
  it.each([
    ["planning", "Todo"], ["approved", "In progress"], ["running", "In progress"], ["in-review", "In review"], ["done", "Done"],
  ] as const)("Zustandswechsel %s ⇒ %s (ein Lesen, ein Schreiben, Audit)", async (status, name) => {
    const t = setup({ task: task({ status }) });
    expect(await t.sync.handle("t1", status)).toBe("set");
    expect(t.calls).toEqual(["get acme/widgets#5", `set acme/widgets#5 ${name}`]);
    expect(t.audits).toHaveLength(1);
    expect(t.audits[0]).toMatchObject({ action: "ticket.set-status", actor: { kind: "system" }, target: { type: "ticket", id: "acme/widgets#5" }, result: "ok", detail: `Status ${name}` });
  });

  it.each(["rejected", "failed", "cancelled"] as const)("%s ⇒ kein Aufruf", async (status) => {
    const t = setup();
    expect(await t.sync.handle("t1", status)).toBe("skipped");
    expect(t.calls).toEqual([]);
    expect(t.provider.capabilities).not.toHaveBeenCalled();
  });

  it.each([{ name: "Done", category: "done" }, { name: "Not planned", category: "closed" }, { name: "Duplicate", category: "closed" }])("Mensch hat %j gesetzt ⇒ unverändert", async (current) => {
    for (const status of ["planning", "running", "in-review", "done"] as const) {
      const t = setup({ current });
      await t.sync.handle("t1", status);
      expect(sets(t.calls)).toEqual([]);
      expect(t.audits).toEqual([]);
    }
  });

  it("schon auf dem Ziel (GitHubs Automatik) ⇒ kein Schreiben", async () => {
    const t = setup({ current: { name: "In progress", category: "in_progress" } });
    expect(await t.sync.handle("t1", "running")).toBe("unchanged");
    expect(sets(t.calls)).toEqual([]);
  });

  it("Ticket steht weiter als das Ziel ⇒ unverändert", async () => {
    const t = setup({ current: { name: "In review", category: "in_review" } });
    await t.sync.handle("t1", "planning");
    await t.sync.handle("t1", "running");
    expect(sets(t.calls)).toEqual([]);
  });

  it("Reparatur nach in-review ⇒ zurück auf In progress, sonst nicht", async () => {
    const t = setup({ current: { name: "In review", category: "in_review" } });
    await t.sync.handle("t1", "in-review");
    await t.sync.handle("t1", "running");
    expect(sets(t.calls)).toEqual(["set acme/widgets#5 In progress"]);
    const u = setup({ current: { name: "In review", category: "in_review" } });
    await u.sync.handle("t1", "queued"); // kein vorheriger in-review
    expect(sets(u.calls)).toEqual([]);
  });

  it("unlesbarer Status (offenes Issue ohne Feld) ⇒ wird gesetzt", async () => {
    const t = setup({ current: undefined });
    expect(await t.sync.handle("t1", "planning")).toBe("set");
  });

  it("Einstellung aus ⇒ keinerlei Aufruf, auch kein Lesen", async () => {
    const t = setup({ enabled: false });
    expect(await t.sync.handle("t1", "planning")).toBe("off");
    expect(t.calls).toEqual([]);
    expect(t.provider.capabilities).not.toHaveBeenCalled();
  });

  it("Repo ohne Status (Fähigkeit false) ⇒ aus, ohne Fehler, einmal Log, kein weiterer Versuch", async () => {
    const t = setup({ nativeStatus: false });
    expect(await t.sync.handle("t1", "planning")).toBe("off");
    expect(await t.sync.handle("t1", "running")).toBe("off");
    expect(t.calls).toEqual([]);
    expect(t.provider.capabilities).toHaveBeenCalledTimes(1);
    expect(t.log.info).toHaveBeenCalledTimes(1);
    expect(t.audits).toEqual([]);
  });

  it("UnsupportedError beim Setzen ⇒ aus, kein Audit, kein weiterer Versuch", async () => {
    const t = setup({ setError: Object.assign(new Error("keine Status"), { name: "UnsupportedError" }) });
    await expect(t.sync.handle("t1", "planning")).resolves.toBe("off");
    await expect(t.sync.handle("t1", "running")).resolves.toBe("off");
    expect(t.provider.setNativeStatus).toHaveBeenCalledTimes(1);
    expect(t.log.info).toHaveBeenCalledTimes(1);
    expect(t.audits).toEqual([]);
  });

  it("echter Fehler beim Setzen wird geworfen und als failed protokolliert", async () => {
    const t = setup({ setError: Object.assign(new Error("HTTP 500"), { status: 500 }) });
    await expect(t.sync.handle("t1", "planning")).rejects.toThrow("HTTP 500");
    expect(t.audits[0]).toMatchObject({ action: "ticket.set-status", result: "failed", status: 500 });
  });

  it("Zielstatus fehlt in der Repo-Liste ⇒ kein Schreiben, Debug-Log", async () => {
    const t = setup({ statuses: [{ name: "Backlog", category: "backlog" }, { name: "Done", category: "done" }] });
    expect(await t.sync.handle("t1", "planning")).toBe("unchanged");
    expect(sets(t.calls)).toEqual([]);
    expect(t.log.debug).toHaveBeenCalled();
  });

  it("umbenannter Status wird über die Kategorie gefunden", async () => {
    const t = setup({ statuses: [{ name: "Bereit", category: "todo" }] });
    await t.sync.handle("t1", "planning");
    expect(sets(t.calls)).toEqual(["set acme/widgets#5 Bereit"]);
  });

  it("überholte Aufgabe, Aufgabe ohne Tracker, ohne Aufgabe ⇒ nichts", async () => {
    for (const o of [{ superseded: true }, { task: task({ source: { kind: "chat" } }) }] as Opts[]) {
      const t = setup(o);
      expect(await t.sync.handle("t1", "planning")).toBe("skipped");
      expect(t.calls).toEqual([]);
    }
  });
});
