import { describe, expect, it, vi } from "vitest";
import { chatSetup, type ChatEnv } from "./chat-helpers.js";
import { asSession } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type Origin = { origin: { service: string; channel?: string; direct: boolean } | null };
const tasksOf = (e: ChatEnv) => e.h.quine.storage.tasks.list({ projectId: e.project.id });

describe("GET /api/tasks/:id/chat", () => {
  it("Kanal: nur Dienst, Kanal und direct; nie Nutzer oder Text", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Geheimer Titel");
    const task = (await tasksOf(e))[0];
    const r = await asSession(e.h, e.carol.session)<Origin>("GET", `/api/tasks/${task?.id}/chat`);
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ origin: { service: "telegram", channel: "-1001", direct: false } });
    expect(JSON.stringify(r.json)).not.toContain(e.bob.chat);
    expect(JSON.stringify(r.json)).not.toContain("Geheimer");
  });

  it("Direktnachricht: ohne Kanalkennung (das wäre die Chat-Kennung des Benutzers)", async () => {
    const e = await chatSetup();
    await e.enable({ "chat.directMessages": true });
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Per DM", { direct: true, channel: e.bob.chat });
    const task = (await tasksOf(e))[0];
    const r = await asSession(e.h, e.bob.session)<Origin>("GET", `/api/tasks/${task?.id}/chat`);
    expect(r.json).toEqual({ origin: { service: "telegram", direct: true } });
    expect(JSON.stringify(r.json)).not.toContain(e.bob.chat);
  });

  it("Aufgabe ohne Chat-Herkunft: origin null; unbekannte Aufgabe 404; ohne Sitzung 401", async () => {
    const e = await chatSetup();
    const task = await e.h.task(e.project.id);
    const r = await asSession(e.h, e.bob.session)<Origin>("GET", `/api/tasks/${task.id}/chat`);
    expect(r.json).toEqual({ origin: null });
    expect((await asSession(e.h, e.bob.session)("GET", "/api/tasks/gibt-es-nicht/chat")).status).toBe(404);
    expect((await e.h.request("GET", `/api/tasks/${task.id}/chat`)).status).toBe(401);
  });
});
