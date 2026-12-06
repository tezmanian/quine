import { afterEach, describe, expect, it } from "vitest";
import type { FactoryEvent } from "@quine/plugin-sdk";
import { sanitizeMessage } from "../src/quine.js";
import { listen, type RunningServer } from "../src/server.js";
import { TOKEN, ofType, setup, sleep, type Harness } from "./helpers.js";

type Message = FactoryEvent;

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

/** Fügt die Header des Workers hinzu (Job-ID und Sperr-Token). */
const withHeaders = (init: RequestInit, jobId: string, lockToken: string): RequestInit => ({
  ...init,
  headers: { ...(init.headers as Record<string, string>), "x-quine-job-id": jobId, "x-quine-lock-token": lockToken },
});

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

    const p = (await (await http("/api/projects", post({ name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake", automation: "semi-auto" }))).json()) as { id: string };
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
    await http(`/worker/runs/${claim.run.id}/events`, withHeaders(post([{ type: "message", text: "denke nach" }, { type: "approval_request", action: "git push", risk: "high" }], TOKEN), claim.job.id, claim.job.lockToken));
    await http(`/worker/jobs/${claim.job.id}/complete`, post({ lockToken: claim.job.lockToken, result: { plan: { summary: "Plan" } } }, TOKEN));
    await ui.until((m) => m.some((x) => x.type === "plan.ready") && m.filter((x) => x.type === "task.status").length >= 3);

    const types = ui.messages.map((m) => m.type);
    expect(types.slice(3)).toEqual(["run.event", "run.event", "approval.requested", "plan.ready", "task.status"]);
    expect(ui.messages.find((m) => m.type === "run.event")).toEqual({ type: "run.event", runId: claim.run.id, event: { type: "message", text: "denke nach" }, seq: 1, at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(ui.messages.filter((m) => m.type === "run.event").map((m) => (m as { seq?: number }).seq)).toEqual([1, 2]);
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

    await http("/api/projects", post({ name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" }));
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
    await http("/api/projects", post({ name: "", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" })); // 400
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

    const p = (await (await http("/api/projects", post({ name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" }))).json()) as { id: string };
    const res = await http("/api/tasks", post({ projectId: p.id, title: "trotzdem" }));
    expect(res.status).toBe(201); // schlägt nicht bis zum Aufrufer durch
    expect(((await res.json()) as { status: string }).status).toBe("planning");

    await ui.until((m) => m.some((x) => x.type === "server.error"));
    expect(ui.messages.find((m) => m.type === "server.error")).toEqual({ type: "server.error", message: "Abonnent kaputt", source: "event-bus:task.created", at: expect.any(String) });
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

describe("server.error als FactoryEvent", () => {
  const errors = (h: Harness) => ofType(h.events, "server.error");

  it("ein werfender Abonnent erzeugt ein server.error auf dem Event-Bus (mit source und at), der Aufrufer merkt nichts", async () => {
    const h = await setup();
    h.quine.bus.on("task.created", () => {
      throw new Error("Abonnent kaputt");
    });
    const p = await h.project();
    const t = await h.api<{ status: string }>("POST", "/api/tasks", { projectId: p.id, title: "x" });
    expect(t.status).toBe(201);
    expect(errors(h)).toEqual([{ type: "server.error", message: "Abonnent kaputt", source: "event-bus:task.created", at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) }]);
  });

  it("ohne Stacktrace, nur die erste Zeile, gekürzt", async () => {
    const h = await setup();
    h.quine.bus.on("task.created", () => {
      const e = new Error(`Zeile eins\nZeile zwei\n    at irgendwo (datei.js:1:1)`);
      e.stack = `Error: Zeile eins\n    at irgendwo (datei.js:1:1)`;
      throw e;
    });
    h.quine.bus.on("task.status", () => {
      throw new Error("x".repeat(1000));
    });
    const p = await h.project();
    await h.task(p.id);
    const messages = errors(h).map((e) => e.message);
    expect(messages[0]).toBe("Zeile eins");
    expect(messages[1]).toHaveLength(300);
    expect(messages[1]?.endsWith("...")).toBe(true);
    expect(JSON.stringify(errors(h))).not.toMatch(/datei\.js|\bat \w/);
  });

  it("Secrets (Worker-Token, UI-Token) werden geschwärzt", async () => {
    const h = await setup({ config: { uiToken: "ui-geheim-999" } });
    h.quine.bus.on("task.created", () => {
      throw new Error(`Aufruf mit ${TOKEN} und Bearer ui-geheim-999 abgelehnt`);
    });
    const p = await h.project();
    await h.task(p.id);
    expect(errors(h)[0]?.message).toBe("Aufruf mit *** und Bearer *** abgelehnt");
    expect(JSON.stringify(errors(h))).not.toContain(TOKEN);
    expect(JSON.stringify(errors(h))).not.toContain("ui-geheim-999");
  });

  it("ein Abonnent von server.error, der selbst wirft, löst keine Endlosschleife aus", async () => {
    const h = await setup();
    let calls = 0;
    h.quine.bus.on("server.error", () => {
      calls += 1;
      throw new Error("auch kaputt");
    });
    h.quine.bus.on("task.created", () => {
      throw new Error("erster Fehler");
    });
    const p = await h.project();
    expect((await h.api("POST", "/api/tasks", { projectId: p.id, title: "x" })).status).toBe(201);
    expect(calls).toBe(1);
    expect(errors(h).map((e) => e.message)).toEqual(["erster Fehler"]);
  });

  it("unerwarteter Fehler in der API: 500 ohne Details für den Client, server.error mit source api", async () => {
    const h = await setup();
    h.quine.storage.projects.list = async () => {
      throw new Error("Datenbank kaputt\n    at hinten");
    };
    const r = await h.api<{ error: { code: string; message: string } }>("GET", "/api/projects");
    expect(r.status).toBe(500);
    expect(r.json).toEqual({ error: { code: "internal", message: "Interner Fehler" } });
    expect(errors(h)).toEqual([{ type: "server.error", message: "Datenbank kaputt", source: "api", at: expect.any(String) }]);
  });

  it("erwartete Fehler (400, 404, 409) sind kein server.error", async () => {
    const h = await setup();
    await h.api("GET", "/api/projects/gibt-es-nicht");
    await h.api("POST", "/api/projects", {});
    await h.api("POST", "/api/tasks/x/cancel");
    await h.worker("/claim", {}, "falsch");
    expect(errors(h)).toEqual([]);
  });

  it("die UI bekommt server.error über /events wie jedes andere Ereignis", async () => {
    const h = await setup();
    const { http, port } = await serve(h);
    const ui = await connect(port);
    h.quine.bus.on("task.created", () => {
      throw new Error("Abonnent kaputt");
    });
    const p = (await (await http("/api/projects", post({ name: "P", repoUrl: "https://example.test/r.git", scmPlugin: "@quine/plugin-scm-fake" }))).json()) as { id: string };
    await http("/api/tasks", post({ projectId: p.id, title: "t" }));
    await ui.until((m) => m.some((x) => x.type === "server.error"));
    expect(ui.messages.find((m) => m.type === "server.error")).toMatchObject({ source: "event-bus:task.created", message: "Abonnent kaputt" });
  });
});

describe("sanitizeMessage", () => {
  it("erste Zeile, Secrets geschwärzt (nur ab 4 Zeichen), gekürzt; Nicht-Fehler werden zu Text", () => {
    expect(sanitizeMessage(new Error("a\nb"), [])).toBe("a");
    expect(sanitizeMessage(new Error("Token abc123 und abc123"), ["abc123"])).toBe("Token *** und ***");
    expect(sanitizeMessage(new Error("ab"), ["ab"])).toBe("ab"); // zu kurz, würde Text zerstören
    expect(sanitizeMessage("einfach Text", [])).toBe("einfach Text");
    expect(sanitizeMessage(42, [])).toBe("42");
    expect(sanitizeMessage(new Error("y".repeat(301)), [])).toHaveLength(300);
    expect(sanitizeMessage(new Error("y".repeat(300)), [])).toHaveLength(300);
  });
});
