import { describe, expect, it } from "vitest";
import { ROUTE_ACCESS } from "../src/roles.js";
import { WRITE_TOOLS } from "../src/mcp/write-tools.js";
import { UI_TOKEN, asSession } from "./helpers.js";
import { mcpSetup, type McpHarness, type Person } from "./mcp-helpers.js";

const NAMES = ["approve_plan", "reject_plan", "pause_task", "resume_task", "restart_task", "cancel_task", "archive_task", "restore_task", "set_project_setting", "reset_project_setting"];
const DESTRUCTIVE = ["cancel_task", "archive_task", "reject_plan", "set_project_setting", "reset_project_setting"];

async function setupWrite(write = true) {
  const m = await mcpSetup();
  if (write) await m.h.quine.settings.update({ "mcp.write": true });
  const project = await m.h.project({ name: "Projekt" });
  const admin = await m.token(m.ada, { name: "admin-token", role: "admin" });
  const member = await m.token(m.bob, { name: "member-token", role: "member" });
  const viewer = await m.token(m.carol, { name: "viewer-token", role: "viewer" });
  return { m, project, admin, member, viewer };
}
const listNames = async (m: McpHarness, token: string): Promise<{ name: string; annotations: Record<string, unknown> }[]> =>
  (await m.rpc(token, "tools/list")).json.result.tools as { name: string; annotations: Record<string, unknown> }[];
const setRole = async (m: McpHarness, projectId: string, person: Person, role: string): Promise<void> => {
  expect((await asSession(m.h, m.ada.session)("PUT", `/api/projects/${projectId}/members/${person.id}`, { role })).status).toBe(200);
};
async function planned(m: McpHarness, projectId: string) {
  const task = await m.h.task(projectId, { title: "Aufgabe" });
  const { plan } = await m.h.planned(task.id);
  return { task, planId: (plan as { id: string }).id };
}
const auditOf = async (m: McpHarness, action: string) => (await m.h.quine.audit.list({ action }, { limit: 50 })).entries;

describe("MCP-Schreibwerkzeuge: Liste", () => {
  it("mcp.write aus: keine Schreibwerkzeuge, Aufruf per Name ist unbekannt", async () => {
    const { m, admin, project } = await setupWrite(false);
    expect((await listNames(m, admin.token)).map((t) => t.name)).not.toEqual(expect.arrayContaining(["pause_task"]));
    const { task } = await planned(m, project.id);
    const r = await m.rpc(admin.token, "tools/call", { name: "pause_task", arguments: { taskId: task.id } });
    expect(JSON.stringify(r.json)).toMatch(/not found|unbekannt|nicht gefunden/i);
    expect((await m.h.getTask(task.id)).paused).toBeFalsy();
    const instructions = (await m.rpc(admin.token, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json.result.instructions as string;
    expect(instructions).toContain("nur lesend");
  });

  it("mcp.write an: alle zehn für maintainer/admin, Annotationen, Mitglied nur Aufgabenwerkzeuge, viewer keine", async () => {
    const { m, admin, member, viewer } = await setupWrite();
    const list = await listNames(m, admin.token);
    expect(NAMES.filter((n) => !list.some((t) => t.name === n))).toEqual([]);
    for (const name of NAMES) {
      const a = list.find((t) => t.name === name)?.annotations;
      expect(a?.["readOnlyHint"], name).toBe(false);
      expect(a?.["destructiveHint"], name).toBe(DESTRUCTIVE.includes(name));
      expect(a?.["openWorldHint"], name).toBe(false);
    }
    expect(list.map((t) => t.name).filter((n) => /merge|push/i.test(n))).toEqual([]);
    const names = (await listNames(m, member.token)).map((t) => t.name);
    expect(names).not.toContain("approve_plan");
    // Rolle maintainer global: sieht alle
    expect(WRITE_TOOLS.map((t) => t.name).sort()).toEqual([...NAMES].sort());
    expect((await listNames(m, viewer.token)).map((t) => t.name).filter((n) => NAMES.includes(n))).toEqual([]);
    const instructions = (await m.rpc(admin.token, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json.result.instructions as string;
    expect(instructions).not.toContain("nur lesend");
  });

  it("jedes Werkzeug hat Routen aus ROUTE_ACCESS (nicht GET)", () => {
    for (const tool of WRITE_TOOLS) {
      for (const route of tool.routes) {
        expect(route.startsWith("GET "), tool.name).toBe(false);
        expect(ROUTE_ACCESS[route], `${tool.name}: ${route}`).toBeDefined();
      }
    }
  });
});

describe("MCP-Schreibwerkzeuge: Rechte", () => {
  it("Mitglied darf Aufgabenwerkzeuge; Plan und Einstellungen sind für ihn nicht vorhanden", async () => {
    const { m, project, member } = await setupWrite();
    const { task, planId } = await planned(m, project.id);
    expect((await m.call(member.token, "pause_task", { taskId: task.id })).isError).toBe(false);
    expect((await m.call(member.token, "resume_task", { taskId: task.id })).isError).toBe(false);
    for (const [name, args] of [
      ["approve_plan", { planId }],
      ["reject_plan", { planId, reason: "nein" }],
      ["set_project_setting", { projectId: project.id, key: "project.paused", value: true }],
      ["reset_project_setting", { projectId: project.id, key: "project.paused" }],
    ] as const) {
      const r = await m.call(member.token, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/not found/i);
    }
    expect((await m.h.getTask(task.id)).status).toBe("awaiting-approval");
  });

  it("Maintainer global: Projektrolle member verbietet Plan und Einstellungen (403), Projektrolle maintainer erlaubt sie", async () => {
    const { m, project } = await setupWrite();
    await m.h.quine.storage.auth?.users.update(m.bob.id, { role: "maintainer" as never });
    const t = await m.token(m.bob, { name: "maint", role: "maintainer" });
    const { planId } = await planned(m, project.id);
    await setRole(m, project.id, m.bob, "member");
    for (const [name, args] of [
      ["approve_plan", { planId }],
      ["reject_plan", { planId, reason: "nein" }],
      ["set_project_setting", { projectId: project.id, key: "project.paused", value: true }],
      ["reset_project_setting", { projectId: project.id, key: "project.paused" }],
    ] as const) {
      const r = await m.call(t.token, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.body.error.code, name).toBe("forbidden");
    }
    await setRole(m, project.id, m.bob, "maintainer");
    const ok = await m.call(t.token, "approve_plan", { planId });
    expect(ok.isError, ok.text).toBe(false);
    expect((await m.call(t.token, "set_project_setting", { projectId: project.id, key: "project.paused", value: true })).isError).toBe(false);
  });

  it("Projektrolle viewer: forbidden für jedes Werkzeug; Projekt ohne Zugang: not_found", async () => {
    const { m, project } = await setupWrite();
    await m.h.quine.storage.auth?.users.update(m.bob.id, { role: "maintainer" as never });
    const member = await m.token(m.bob, { name: "maint", role: "maintainer" });
    const { task, planId } = await planned(m, project.id);
    await setRole(m, project.id, m.bob, "viewer");
    const calls: [string, Record<string, unknown>][] = [
      ["pause_task", { taskId: task.id }],
      ["resume_task", { taskId: task.id }],
      ["restart_task", { taskId: task.id }],
      ["cancel_task", { taskId: task.id }],
      ["archive_task", { taskId: task.id }],
      ["restore_task", { taskId: task.id }],
    ];
    for (const [name, args] of calls) {
      const r = await m.call(member.token, name, args);
      expect(r.body.error?.code, name).toBe("forbidden");
    }
    expect((await m.call(member.token, "approve_plan", { planId })).body.error.code).toBe("forbidden");
    expect((await m.call(member.token, "set_project_setting", { projectId: project.id, key: "project.paused", value: true })).body.error.code).toBe("forbidden");
    await setRole(m, project.id, m.bob, "none");
    for (const [name, args] of calls) expect((await m.call(member.token, name, args)).body.error?.code, name).toBe("not_found");
    expect((await m.call(member.token, "approve_plan", { planId })).body.error.code).toBe("not_found");
    expect((await m.call(member.token, "set_project_setting", { projectId: project.id, key: "project.paused", value: true })).body.error.code).toBe("not_found");
    expect((await m.h.getTask(task.id)).status).toBe("awaiting-approval");
  });

  it("Token-Höchstrolle begrenzt die Rechte des Admins", async () => {
    const { m, project } = await setupWrite();
    const { task, planId } = await planned(m, project.id);
    const limited = await m.token(m.ada, { name: "begrenzt", role: "member" });
    expect((await m.call(limited.token, "set_project_setting", { projectId: project.id, key: "project.paused", value: true })).isError).toBe(true);
    expect((await listNames(m, limited.token)).map((t) => t.name)).not.toContain("approve_plan");
    expect((await m.call(limited.token, "approve_plan", { planId })).isError).toBe(true);
    expect((await m.call(limited.token, "pause_task", { taskId: task.id })).isError).toBe(false);
  });
});

describe("MCP-Schreibwerkzeuge: Wirkung", () => {
  it("Plan freigeben und ablehnen; Begründung ist Pflicht; Verlauf nennt MCP", async () => {
    const { m, project, admin } = await setupWrite();
    const a = await planned(m, project.id);
    const b = await planned(m, project.id);
    for (const args of [{ planId: a.planId }, { planId: a.planId, reason: "   " }]) {
      const r = await m.call(admin.token, "reject_plan", args);
      expect(r.isError).toBe(true);
      expect(r.body.error?.code ?? r.text).toMatch(/invalid_request|reason/);
    }
    expect((await m.h.quine.storage.plans.get(a.planId))?.approval).toBeUndefined();
    const rej = await m.call(admin.token, "reject_plan", { planId: a.planId, reason: "zu groß" });
    expect(rej.isError, rej.text).toBe(false);
    const rejected = await m.h.quine.storage.plans.get(a.planId);
    expect(rejected?.approval?.decision).toBe("rejected");
    expect(rejected?.approval?.comment).toContain("zu groß");
    expect(rejected?.approval?.comment).toContain("über MCP (Token admin-token) von ");
    expect(rejected?.approval?.by).toBe(m.ada.id);
    const again = await m.call(admin.token, "reject_plan", { planId: a.planId, reason: "nochmal" });
    expect(again.body.error.code).toBe("plan_already_decided");

    const ok = await m.call(admin.token, "approve_plan", { planId: b.planId, comment: "passt" });
    expect(ok.isError, ok.text).toBe(false);
    const approved = await m.h.quine.storage.plans.get(b.planId);
    expect(approved?.approval?.decision).toBe("approved");
    expect(approved?.approval?.comment).toContain("passt");
    expect(approved?.approval?.comment).toContain("über MCP (Token admin-token)");
    expect(ok.body.data.task.id).toBe(b.task.id);
    expect((await m.call(admin.token, "approve_plan", { planId: b.planId })).body.error.code).toBe("plan_already_decided");
    expect((await m.call(admin.token, "approve_plan", { planId: "gibt-es-nicht" })).body.error.code).toBe("not_found");
  });

  it("Pause, Fortsetzen, Archiv und Wiederherstellen mit Verlaufstext", async () => {
    const { m, project, admin } = await setupWrite();
    const { task } = await planned(m, project.id);
    const paused = await m.call(admin.token, "pause_task", { taskId: task.id });
    expect(paused.isError, paused.text).toBe(false);
    expect(m.h.quine.taskPauses.get(task.id)?.by).toMatch(/^über MCP \(Token admin-token\) von /);
    expect((await m.call(admin.token, "pause_task", { taskId: task.id })).isError).toBe(false); // idempotent
    expect((await m.call(admin.token, "resume_task", { taskId: task.id })).isError).toBe(false);
    expect((await m.h.getTask(task.id)).paused).toBeFalsy();
    // Archiv: wartende Freigabe ⇒ 409, nach dem Abbruch geht es
    const blocked = await m.call(admin.token, "archive_task", { taskId: task.id });
    expect(blocked.body.error.code).toBe("task_needs_human");
    const cancelled = await m.call(admin.token, "cancel_task", { taskId: task.id, reason: "nicht mehr nötig" });
    expect(cancelled.isError, cancelled.text).toBe(false);
    expect(cancelled.body.data.status).toBe("cancelled");
    const archived = await m.call(admin.token, "archive_task", { taskId: task.id });
    expect(archived.isError, archived.text).toBe(false);
    expect(m.h.quine.taskArchive.get(task.id)).toMatchObject({ state: "archived", by: expect.stringMatching(/^über MCP \(Token admin-token\) von /) });
    const restored = await m.call(admin.token, "restore_task", { taskId: task.id });
    expect(restored.isError, restored.text).toBe(false);
    expect(m.h.quine.taskArchive.get(task.id)).toMatchObject({ state: "restored", by: expect.stringMatching(/^über MCP \(Token admin-token\) von /) });
  });

  it("cancel_task: Abbruchgrund nennt MCP; restart_task nur aus failed/cancelled (409 sonst)", async () => {
    const { m, project, admin } = await setupWrite();
    const { task } = await planned(m, project.id);
    const early = await m.call(admin.token, "restart_task", { taskId: task.id });
    expect(early.isError).toBe(true);
    expect(early.body.error.code).toBe("invalid_transition");
    await m.call(admin.token, "cancel_task", { taskId: task.id, reason: "weg damit" });
    const cancelled = m.h.events.filter((e) => e.type === "task.status" && e.taskId === task.id && e.status === "cancelled");
    expect(cancelled).toHaveLength(1);
    const reason = (cancelled[0] as unknown as { reason: string }).reason;
    expect(reason).toContain("weg damit");
    expect(reason).toContain("über MCP (Token admin-token) von ");
    const restarted = await m.call(admin.token, "restart_task", { taskId: task.id });
    expect(restarted.isError, restarted.text).toBe(false);
    expect(restarted.body.data.status).not.toBe("cancelled");
  });

  it("planning.split=suggest: gleiche Fähigkeitsprüfung wie die REST-Route (Tracker ohne Teil-Ticket-Methoden: Fehler)", async () => {
    const { m, project, admin } = await setupWrite();
    const r = await m.call(admin.token, "set_project_setting", { projectId: project.id, key: "planning.split", value: "suggest" });
    expect(r.isError, r.text).toBe(true);
  });

  it("Einstellung setzen und zurücksetzen; nur Registerschlüssel; kein Wert im Audit", async () => {
    const { m, project, admin } = await setupWrite();
    const set = await m.call(admin.token, "set_project_setting", { projectId: project.id, key: "prompts.planner", value: "GEHEIMER-PROMPT-TEXT" });
    expect(set.isError, set.text).toBe(false);
    expect(JSON.stringify(await m.h.quine.settings.projectEntries(project.id))).toContain("GEHEIMER-PROMPT-TEXT");
    const history = await m.h.quine.settings.historyOf(project.id);
    expect(history.length).toBeGreaterThan(0);
    const reset = await m.call(admin.token, "reset_project_setting", { projectId: project.id, key: "prompts.planner" });
    expect(reset.isError, reset.text).toBe(false);
    expect(JSON.stringify(await m.h.quine.settings.projectEntries(project.id))).not.toContain("GEHEIMER-PROMPT-TEXT");
    for (const key of ["name", "repoUrl", "gibt.es.nicht"]) {
      const r = await m.call(admin.token, "set_project_setting", { projectId: project.id, key, value: "x" });
      expect(r.body.error.code, key).toBe("invalid_settings");
    }
    expect((await m.call(admin.token, "set_project_setting", { projectId: project.id, key: "board.maxCards", value: "viele" })).body.error.code).toBe("invalid_settings");
    expect((await m.call(admin.token, "set_project_setting", { projectId: "gibt-es-nicht", key: "project.paused", value: true })).body.error.code).toBe("not_found");
    const entries = await auditOf(m, "settings");
    expect(JSON.stringify(await m.h.quine.audit.list({}, { limit: 100 }))).not.toContain("GEHEIMER-PROMPT-TEXT");
    expect(entries).toBeDefined();
  });
});

describe("MCP-Schreibwerkzeuge: Audit", () => {
  it("Eintrag mit kind token, tokenId, Detail; abgewiesene und fehlgeschlagene Aufrufe auch; Token-Name geschwärzt", async () => {
    const { m, project } = await setupWrite();
    const named = await m.token(m.ada, { name: `leak-${UI_TOKEN}`, role: "admin" });
    const { task } = await planned(m, project.id);
    expect((await m.call(named.token, "pause_task", { taskId: task.id })).isError).toBe(false);
    expect((await m.call(named.token, "archive_task", { taskId: task.id })).isError).toBe(true); // 409
    const all = (await m.h.quine.audit.list({}, { limit: 100 })).entries.filter((e) => e.detail === "über MCP");
    const pause = all.find((e) => e.action === "task.pause");
    expect(pause).toMatchObject({ result: "ok", projectId: project.id, target: { type: "task", id: task.id }, actor: { kind: "token", tokenId: named.id, id: m.ada.id } });
    const archive = all.find((e) => e.action === "task.archive");
    expect(archive?.result).toBe("failed");
    expect(archive?.status).toBe(409);
    const by = m.h.quine.taskPauses.get(task.id)?.by ?? "";
    expect(by).toContain("über MCP (Token leak-");
    expect(by).not.toContain(UI_TOKEN);
    expect(JSON.stringify(await m.h.quine.audit.list({}, { limit: 100 }))).not.toContain(UI_TOKEN);
  });

  it("ohne Recht: Eintrag denied, Zustand unverändert", async () => {
    const { m, project } = await setupWrite();
    await m.h.quine.storage.auth?.users.update(m.bob.id, { role: "maintainer" as never });
    const member = await m.token(m.bob, { name: "maint", role: "maintainer" });
    await setRole(m, project.id, m.bob, "member");
    const { task, planId } = await planned(m, project.id);
    expect((await m.call(member.token, "approve_plan", { planId })).body.error.code).toBe("forbidden");
    const entry = (await m.h.quine.audit.list({ action: "plan.approve" }, { limit: 10 })).entries[0];
    expect(entry).toMatchObject({ result: "denied", status: 403, code: "forbidden", actor: { kind: "token" } });
    expect((await m.h.getTask(task.id)).status).toBe("awaiting-approval");
  });
});
