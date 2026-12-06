import { afterEach, describe, expect, it } from "vitest";
import type { FactoryEvent } from "@quine/plugin-sdk";
import { listen, type RunningServer } from "../src/server.js";
import type { ServerErrorMessage } from "../src/hub.js";
import { TOKEN, setup, sleep, type Harness } from "./helpers.js";

type Message = FactoryEvent | ServerErrorMessage;

const servers: RunningServer[] = [];
const sockets: WebSocket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.close();
  for (const s of servers.splice(0)) await s.close();
});

async function serve(h: Harness): Promise<{ http: (path: string, init?: RequestInit) => Promise<Response>; url: string; port: number }> {
  const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
  servers.push(server);
  const url = `http://127.0.0.1:${server.port}`;
  return { port: server.port, url, http: (path, init) => fetch(`${url}${path}`, init) };
}

/** Verbindet `/events` und sammelt alle Nachrichten. */
async function connect(port: number): Promise<{ messages: Message[]; ws: WebSocket; until(pred: (m: Message[]) => boolean): Promise<void> }> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/events`);
  sockets.push(ws);
  const messages: Message[] = [];
  ws.addEventListener("message", (e) => messages.push(JSON.parse(String(e.data)) as Message));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket konnte nicht verbinden")), { once: true });
  });
  const until = async (pred: (m: Message[]) => boolean): Promise<void> => {
    for (let i = 0; i < 100; i++) {
      if (pred(messages)) return;
      await sleep(20);
    }
    throw new Error(`Erwartete Nachrichten kamen nicht an: ${JSON.stringify(messages.map((m) => m.type))}`);
  };
  return { messages, ws, until };
}

const post = (body: unknown, token?: string): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

describe("WebSocket /events", () => {
  it("sendet alle FactoryEvents an die UI, in Reihenfolge", async () => {
    const h = await setup();
    const { http, port } = await serve(h);
    const ui = await connect(port);

    const p = (await (await http("/api/projects", post({ name: "P", repoUrl: "r", scmPlugin: "s", automation: "semi-auto" }))).json()) as { id: string };
    const t = (await (await http("/api/tasks", post({ projectId: p.id, title: "Etwas" }))).json()) as { id: string };
    await ui.until((m) => m.filter((x) => x.type === "task.status").length >= 2);
    expect(ui.messages.map((m) => m.type)).toEqual(["task.created", "task.status", "task.status"]);
    expect(ui.messages[0]).toMatchObject({ type: "task.created", task: { id: t.id, status: "new" } });
    expect(ui.messages.slice(1)).toEqual([
      { type: "task.status", taskId: t.id, status: "triage", via: "triage" },
      { type: "task.status", taskId: t.id, status: "planning", via: "triaged" },
    ]);

    // Worker-Seite: claim, Ereignisse, Plan
    const claim = (await (await http("/worker/claim", post({}, TOKEN))).json()) as { job: { id: string; lockToken: string }; run: { id: string } };
    await http(`/worker/runs/${claim.run.id}/events`, post([{ type: "message", text: "denke nach" }, { type: "approval_request", action: "git push", risk: "high" }], TOKEN));
    await http(`/worker/jobs/${claim.job.id}/complete`, post({ lockToken: claim.job.lockToken, result: { plan: { summary: "Plan" } } }, TOKEN));
    await ui.until((m) => m.some((x) => x.type === "plan.ready") && m.filter((x) => x.type === "task.status").length >= 3);

    const types = ui.messages.map((m) => m.type);
    expect(types.slice(3)).toEqual(["run.event", "run.event", "approval.requested", "plan.ready", "task.status"]);
    expect(ui.messages.find((m) => m.type === "run.event")).toEqual({ type: "run.event", runId: claim.run.id, event: { type: "message", text: "denke nach" } });
    expect(ui.messages.at(-1)).toMatchObject({ type: "task.status", status: "awaiting-approval", via: "plan-ready" });
  });

  it("mehrere Clients bekommen dasselbe; ein getrennter Client stört nicht", async () => {
    const h = await setup();
    const { http, port } = await serve(h);
    const a = await connect(port);
    const b = await connect(port);
    const gone = await connect(port);
    await until(() => h.quine.hub.size === 3);
    gone.ws.close();
    await until(() => h.quine.hub.size === 2);

    await http("/api/projects", post({ name: "P", repoUrl: "r", scmPlugin: "s" }));
    const p = (await h.quine.storage.projects.list())[0];
    await http("/api/tasks", post({ projectId: p?.id, title: "x" }));
    await a.until((m) => m.length >= 3);
    await b.until((m) => m.length >= 3);
    expect(a.messages).toEqual(b.messages);
    expect(h.quine.hub.size).toBe(2);
  });

  it("Ereignisse abgelehnter Aktionen werden nicht gesendet", async () => {
    const h = await setup();
    const { http, port } = await serve(h);
    const ui = await connect(port);
    await http("/api/projects", post({ name: "", repoUrl: "r", scmPlugin: "s" })); // 400
    await http("/worker/claim", post({}, "falsch")); // 401
    await http("/api/tasks/gibt-es-nicht/cancel", post({})); // 404
    await sleep(100);
    expect(ui.messages).toEqual([]);
  });

  it("ein werfender Abonnent bricht nichts ab: Fehler wird geloggt und als server.error an die UI gesendet", async () => {
    const h = await setup();
    const { http, port } = await serve(h);
    const ui = await connect(port);
    h.quine.bus.on("task.created", () => {
      throw new Error("Abonnent kaputt");
    });

    const p = (await (await http("/api/projects", post({ name: "P", repoUrl: "r", scmPlugin: "s" }))).json()) as { id: string };
    const res = await http("/api/tasks", post({ projectId: p.id, title: "trotzdem" }));
    expect(res.status).toBe(201); // schlägt nicht bis zum Aufrufer durch
    expect(((await res.json()) as { status: string }).status).toBe("planning");

    await ui.until((m) => m.some((x) => x.type === "server.error"));
    expect(ui.messages.find((m) => m.type === "server.error")).toEqual({ type: "server.error", message: "Abonnent kaputt", during: "task.created" });
    // Die UI hat das Ereignis selbst trotzdem bekommen, und die Statusänderungen folgen.
    expect(ui.messages.filter((m) => m.type === "task.created")).toHaveLength(1);
    expect(ui.messages.filter((m) => m.type === "task.status")).toHaveLength(2);
  });
});

async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (pred()) return;
    await sleep(20);
  }
  throw new Error("Bedingung wurde nicht erfüllt");
}
