import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket as WsClient } from "ws";
import type { AgentEvent, Task } from "@quine/plugin-sdk";
import { createApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { RunHistory } from "../src/run-history.js";
import { listen, type RunningServer } from "../src/server.js";
import { TicketStore } from "../src/tickets.js";
import { pushResult, setup, sleep, tempDir, transitions, type Harness } from "./helpers.js";

const UI = "ui-token-geheim-42";
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.close();
});

/** Uhr, die der Test vorstellen kann. */
function clock(start = Date.UTC(2026, 11, 6, 12, 0, 0)) {
  let t = start;
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
}

/** Verbindet per WebSocket (mit `ws`, damit ein Origin-Header gesetzt werden kann); Ergebnis: offen oder HTTP-Status der Ablehnung. */
function connect(url: string, origin?: string): Promise<{ result: "open"; ws: WsClient } | { result: "rejected"; status: number }> {
  return new Promise((resolve) => {
    const ws = new WsClient(url, origin === undefined ? {} : { headers: { Origin: origin } });
    ws.once("open", () => resolve({ result: "open", ws }));
    ws.once("unexpected-response", (_req, res) => {
      resolve({ result: "rejected", status: res.statusCode ?? 0 });
      res.resume();
    });
    ws.once("error", () => undefined);
  });
}

async function serve(h: Harness): Promise<{ port: number; ws: (query?: string, origin?: string) => ReturnType<typeof connect> }> {
  const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
  servers.push(server);
  return { port: server.port, ws: (query = "", origin) => connect(`ws://127.0.0.1:${server.port}/events${query}`, origin) };
}

const ticketOf = async (h: Harness): Promise<string> => (await h.api<{ ticket: string }>("POST", "/api/events-ticket")).json.ticket;

describe("WebSocket-Ticket (Entscheidung 0013, Punkt 2)", () => {
  it("POST /api/events-ticket liefert ein zufälliges Ticket mit Ablaufzeit 60 s später; ohne UI-Token 401", async () => {
    const c = clock();
    const h = await setup({ config: { uiToken: UI }, now: c.now });
    expect((await h.request("POST", "/api/events-ticket")).status).toBe(401);
    const a = (await h.api<{ ticket: string; expiresAt: string }>("POST", "/api/events-ticket")).json;
    const b = (await h.api<{ ticket: string; expiresAt: string }>("POST", "/api/events-ticket")).json;
    expect(a.ticket).toMatch(/^[A-Za-z0-9_-]{30,}$/);
    expect(a.ticket).not.toBe(b.ticket);
    expect(a.expiresAt).toBe(new Date(c.now().getTime() + 60_000).toISOString());
  });

  it("ein gültiges Ticket öffnet die Verbindung genau einmal; das zweite Mal 401", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const s = await serve(h);
    const ticket = await ticketOf(h);
    const first = await s.ws(`?ticket=${ticket}`);
    expect(first.result).toBe("open");
    if (first.result === "open") first.ws.close();
    expect(await s.ws(`?ticket=${ticket}`)).toEqual({ result: "rejected", status: 401 });
  });

  it("ein abgelaufenes Ticket (nach 60 s) wird abgewiesen", async () => {
    const c = clock();
    const h = await setup({ config: { uiToken: UI }, now: c.now });
    const s = await serve(h);
    const ticket = await ticketOf(h);
    c.advance(59_000);
    expect(h.quine.tickets.size).toBe(1);
    c.advance(1_001);
    expect(await s.ws(`?ticket=${ticket}`)).toEqual({ result: "rejected", status: 401 });
    expect(h.quine.tickets.size).toBe(0);
  });

  it("kein Ticket, falsches Ticket, ?access_token= mit richtigem UI-Token: alles 401", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const s = await serve(h);
    expect(await s.ws()).toEqual({ result: "rejected", status: 401 });
    expect(await s.ws("?ticket=gibt-es-nicht")).toEqual({ result: "rejected", status: 401 });
    expect(await s.ws(`?access_token=${UI}`)).toEqual({ result: "rejected", status: 401 });
    expect(await s.ws(`?ticket=${UI}`)).toEqual({ result: "rejected", status: 401 }); // das UI-Token ist kein Ticket
  });

  it("ein Ticket gilt nicht für die API", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const ticket = await ticketOf(h);
    expect((await h.request("GET", `/api/projects?ticket=${ticket}`)).status).toBe(401);
    expect((await h.request("GET", "/api/projects", undefined, { authorization: `Bearer ${ticket}` })).status).toBe(401);
  });

  it("ohne UI-Token (lokaler Betrieb) braucht /events kein Ticket", async () => {
    const h = await setup();
    const s = await serve(h);
    const r = await s.ws();
    expect(r.result).toBe("open");
    if (r.result === "open") r.ws.close();
  });

  it("TicketStore: Tickets sind nur im Speicher; verbrauchte und abgelaufene werden aufgeräumt", () => {
    const c = clock();
    const store = new TicketStore(c.now, 1000);
    const { ticket } = store.issue();
    expect(store.consume(ticket)).toEqual({});
    expect(store.consume(ticket)).toBeUndefined();
    expect(store.consume(undefined)).toBeUndefined();
    expect(store.consume("")).toBeUndefined();
    store.issue();
    c.advance(2000);
    expect(store.size).toBe(0);
  });
});

describe("Ursprung (QUINE_WEB_ORIGIN)", () => {
  it("fremde Ursprünge werden mit 403 abgewiesen, auch mit gültigem Ticket und ohne UI-Token; der Ursprung der Web-UI geht", async () => {
    const h = await setup({ config: { uiToken: UI } });
    const s = await serve(h);
    expect(await s.ws(`?ticket=${await ticketOf(h)}`, "http://evil.test")).toEqual({ result: "rejected", status: 403 });
    expect(await s.ws(`?ticket=${await ticketOf(h)}`, "http://localhost:3000.evil.test")).toEqual({ result: "rejected", status: 403 });
    expect(await s.ws(`?ticket=${await ticketOf(h)}`, "null")).toEqual({ result: "rejected", status: 403 });
    for (const origin of ["http://localhost:3000", "http://127.0.0.1:3000"]) {
      const r = await s.ws(`?ticket=${await ticketOf(h)}`, origin);
      expect([origin, r.result]).toEqual([origin, "open"]);
      if (r.result === "open") r.ws.close();
    }
    // Die Ablehnung wegen des Ursprungs verbraucht kein Ticket nicht nötig; sie geschieht vor der Prüfung.
    const open = await setup();
    const o = await serve(open);
    expect(await o.ws("", "http://evil.test")).toEqual({ result: "rejected", status: 403 });
  });

  it("QUINE_WEB_ORIGIN ersetzt die Standardwerte (mehrere, kommagetrennt, Groß-/Kleinschreibung egal); Pfade werden entfernt", async () => {
    const h = await setup({ env: { QUINE_WEB_ORIGIN: "https://Quine.Example.org, http://intern:8080/" } });
    expect(h.quine.config.webOrigins).toEqual(["https://quine.example.org", "http://intern:8080"]);
    const app = createApp(h.quine);
    const ask = (origin: string) => app.request("/events", { headers: { origin } });
    expect((await ask("https://quine.example.org")).status).not.toBe(403);
    expect((await ask("https://QUINE.example.org")).status).not.toBe(403);
    expect((await ask("http://intern:8080")).status).not.toBe(403);
    expect((await ask("http://localhost:3000")).status).toBe(403);
    expect(((await ask("http://evil.test")).json() as Promise<{ error: { code: string } }>).then((j) => j.error.code)).resolves.toBe("origin_not_allowed");
  });

  it("ungültige QUINE_WEB_ORIGIN-Werte verhindern den Start", () => {
    const dir = tempDir();
    expect(() => loadConfig({ QUINE_DATA_DIR: dir, QUINE_WEB_ORIGIN: "kein url" })).toThrow(/QUINE_WEB_ORIGIN/);
    expect(() => loadConfig({ QUINE_DATA_DIR: dir, QUINE_WEB_ORIGIN: "ftp://x" })).toThrow(/http/);
  });

  it("Standardport ist 3001", () => {
    expect(loadConfig({ QUINE_DATA_DIR: tempDir() }).config.port).toBe(3001);
  });
});

describe("Verlauf der Lauf-Ereignisse", () => {
  const events: AgentEvent[] = [
    { type: "message", text: "Ich fange an" },
    { type: "tool_call", name: "Read", input: { file_path: "/workspace/a.ts" } },
    { type: "file_change", path: "a.ts" },
    { type: "done", ok: true, summary: "fertig" },
  ];

  async function claimed(h: Harness) {
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    if (!claim) throw new Error("kein Job");
    return claim;
  }

  it("gelöschter Verlauf: events, log und Lauf melden es; nie vorhandener Verlauf bleibt ohne Hinweis", async () => {
    const h = await setup();
    const claim = await claimed(h);
    const id = claim.run.id;
    const never = await h.api<Record<string, unknown>>("GET", `/api/runs/${id}/events`);
    expect(never.json).toEqual({ events: [], truncated: false });
    const app = createApp(h.quine);
    expect(await (await app.request(`/api/runs/${id}/log`)).text()).toBe(""); // leer, kein Hinweis
    expect(((await h.api<{ patchDeleted?: boolean }>("GET", `/api/runs/${id}`)).json).patchDeleted).toBeUndefined();
    await h.sendEvents(claim, events.slice(0, 1));
    await h.quine.history.flush(id);
    await h.quine.history.deleteRun(id);
    await h.quine.pruned.set(id, { at: "2026-12-11T00:00:00.000Z", reason: "retention", history: true, patch: true });
    const gone = await h.api<{ events: unknown[]; deleted?: boolean; historyDeleted?: boolean }>("GET", `/api/runs/${id}/events`);
    expect(gone.json).toEqual({ events: [], truncated: false, deleted: true, historyDeleted: true });
    const log = await h.quine.history.read(id);
    expect(log.deleted).toBe(true);
    const text = await (await app.request(`/api/runs/${id}/log`)).text();
    expect(text).toContain("Verlauf gelöscht (Aufbewahrung)");
    const run = await h.api<{ patch: unknown; patchDeleted?: boolean }>("GET", `/api/runs/${id}`);
    expect(run.json).toMatchObject({ patch: null, patchDeleted: true });
  });

  it("GET /api/runs/:id/events liefert alle Ereignisse in Reihenfolge mit Zeitstempel", async () => {
    const c = clock();
    const h = await setup({ now: c.now });
    const claim = await claimed(h);
    expect((await h.api<{ events: unknown[]; truncated: boolean }>("GET", `/api/runs/${claim.run.id}/events`)).json).toEqual({ events: [], truncated: false });
    await h.sendEvents(claim, events.slice(0, 2));
    c.advance(5000);
    await h.sendEvents(claim, events.slice(2));
    const r = await h.api<{ events: { at: string; event: AgentEvent }[]; truncated: boolean }>("GET", `/api/runs/${claim.run.id}/events`);
    expect(r.status).toBe(200);
    expect(r.json.truncated).toBe(false);
    expect(r.json.events.map((e) => e.event)).toEqual(events);
    expect(r.json.events[0]?.at).toBe("2026-12-06T12:00:00.000Z");
    expect(r.json.events[3]?.at).toBe("2026-12-06T12:00:05.000Z");
  });

  it("seq und at (Entscheidung 0014, Punkt 7): fortlaufend je Lauf ab 1, vom Server vergeben, im Verlauf und über den WebSocket gleich", async () => {
    const c = clock();
    const h = await setup({ now: c.now });
    const server = await listen(h.quine, { port: 0, host: "127.0.0.1" });
    servers.push(server);
    const socket = await connect(`ws://127.0.0.1:${server.port}/events`);
    if (socket.result !== "open") throw new Error("keine Verbindung");
    const seen: { type: string; runId?: string; seq?: number; at?: string }[] = [];
    socket.ws.on("message", (data) => seen.push(JSON.parse(String(data)) as { type: string }));
    const claim = await claimed(h);
    await h.sendEvents(claim, events.slice(0, 3));
    c.advance(2000);
    await h.sendEvents(claim, events.slice(3));
    const other = await h.claim({ kinds: ["plan"] }); // zweiter Lauf: eigene Zählung
    void other;
    for (let i = 0; i < 100 && seen.filter((m) => m.type === "run.event").length < 4; i++) await sleep(20);
    socket.ws.close();
    const live = seen.filter((m) => m.type === "run.event");
    expect(live.map((m) => m.seq)).toEqual([1, 2, 3, 4]);
    expect(live.map((m) => m.at)).toEqual(["2026-12-06T12:00:00.000Z", "2026-12-06T12:00:00.000Z", "2026-12-06T12:00:00.000Z", "2026-12-06T12:00:02.000Z"]);
    const stored = (await h.api<{ events: { seq: number; at: string }[] }>("GET", `/api/runs/${claim.run.id}/events`)).json.events;
    expect(stored.map((e) => ({ seq: e.seq, at: e.at }))).toEqual(live.map((m) => ({ seq: m.seq, at: m.at })));
  });

  it("seq setzt nach einem Neustart fort (aus der Datei) und zählt auch bei gekürztem Verlauf weiter; zwei Läufe zählen getrennt", async () => {
    const h = await setup({ config: { runLogMaxBytes: 1024 } });
    const claim = await claimed(h);
    for (let i = 0; i < 20; i++) await h.sendEvents(claim, { type: "message", text: `Nachricht ${i} ${"x".repeat(80)}` });
    const live = h.events.filter((e) => e.type === "run.event");
    expect(live.map((e) => (e.type === "run.event" ? e.seq : 0))).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    await h.quine.history.flush();
    const restarted = new RunHistory(h.dataDir, () => new Date(), { debug() {}, info() {}, warn() {}, error() {} }, 1024);
    expect((await restarted.reserve(claim.run.id, 3)).seq).toBe(stored(await restarted.read(claim.run.id)) + 1);

    const h2 = await setup();
    const a = await claimed(h2);
    await h2.sendEvents(a, events.slice(0, 2));
    const p = await h2.project({ name: "Zweit" });
    await h2.task(p.id, { title: "zweite" });
    const b = await h2.claim({ kinds: ["plan"] });
    await h2.sendEvents(b, events.slice(0, 1));
    const seqs = h2.events.filter((e) => e.type === "run.event").map((e) => (e.type === "run.event" ? `${e.runId === a.run.id ? "a" : "b"}${e.seq}` : ""));
    expect(seqs).toEqual(["a1", "a2", "b1"]);

    function stored(r: { events: { seq: number }[] }): number {
      return r.events.at(-1)?.seq ?? 0;
    }
  });

  it("nach einem Neustart eines Verlaufs ohne seq (alte Dateien) zählen die Zeilen der Reihe nach", async () => {
    const h = await setup();
    const claim = await claimed(h);
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(join(h.dataDir, "runs"), { recursive: true });
    const old = events.slice(0, 3).map((event) => JSON.stringify({ at: "2026-12-01T00:00:00.000Z", event }));
    writeFileSync(join(h.dataDir, "runs", `${claim.run.id}.jsonl`), `${old.join(String.fromCharCode(10))}${String.fromCharCode(10)}`);
    const fresh = new RunHistory(h.dataDir, () => new Date(), { debug() {}, info() {}, warn() {}, error() {} });
    expect((await fresh.read(claim.run.id)).events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect((await fresh.reserve(claim.run.id, 1)).seq).toBe(4);
  });

  it("unbekannter Lauf: 404; die Datei liegt unter <dataDir>/runs/<id>.jsonl, eine JSON-Zeile je Ereignis", async () => {
    const h = await setup();
    expect((await h.api("GET", "/api/runs/gibt-es-nicht/events")).status).toBe(404);
    const claim = await claimed(h);
    await h.sendEvents(claim, events);
    await h.quine.history.flush();
    const file = join(h.dataDir, "runs", `${claim.run.id}.jsonl`);
    expect(existsSync(file)).toBe(true);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    expect(JSON.parse(lines[1] as string)).toMatchObject({ event: { type: "tool_call", name: "Read" } });
  });

  it("nach einem Neustart lesbar: eine neue Instanz auf demselben Datenordner liest den Verlauf, und es wird weiter angehängt", async () => {
    const h = await setup();
    const claim = await claimed(h);
    await h.sendEvents(claim, events.slice(0, 2));
    await h.quine.history.flush();
    const second = new RunHistory(h.dataDir, () => new Date(), { debug() {}, info() {}, warn() {}, error() {} });
    expect((await second.read(claim.run.id)).events.map((e) => e.event)).toEqual(events.slice(0, 2));
    second.append(claim.run.id, events[2] as AgentEvent);
    expect((await second.read(claim.run.id)).events).toHaveLength(3);
  });

  it("nur run.event kommen in den Verlauf (nicht task.status); ungültige Lauf-IDs schreiben keine Datei", async () => {
    const h = await setup();
    const claim = await claimed(h);
    await h.quine.history.flush();
    expect(existsSync(join(h.dataDir, "runs", `${claim.run.id}.jsonl`))).toBe(false);
    h.quine.history.append("../../boese", events[0] as AgentEvent);
    await h.quine.history.flush();
    expect(existsSync(join(h.dataDir, "runs"))).toBe(false);
    expect(await h.quine.history.read("../../boese")).toEqual({ events: [], truncated: false, deleted: false });
  });

  it("Kürzung: Ab der Größengrenze kommt eine Abschlusszeile, danach nichts mehr; auch nach einem Neustart", async () => {
    const h = await setup({ config: { runLogMaxBytes: 2048 } });
    expect(h.quine.config.runLogMaxBytes).toBe(2048);
    const claim = await claimed(h);
    for (let i = 0; i < 40; i++) await h.sendEvents(claim, { type: "message", text: `Nachricht ${i} ${"x".repeat(60)}` });
    const r = await h.api<{ events: { event: { type: string; text?: string } }[]; truncated: boolean }>("GET", `/api/runs/${claim.run.id}/events`);
    expect(r.json.truncated).toBe(true);
    expect(r.json.events.length).toBeGreaterThan(5);
    expect(r.json.events.length).toBeLessThan(40);
    expect(r.json.events[0]?.event.text).toMatch(/^Nachricht 0 /);
    const file = join(h.dataDir, "runs", `${claim.run.id}.jsonl`);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(JSON.parse(lines.at(-1) as string)).toMatchObject({ truncated: true });
    expect(lines.filter((l) => l.includes('"truncated"'))).toHaveLength(1);
    expect(statSync(file).size).toBeLessThan(2048 + 300);

    const count = r.json.events.length;
    await h.sendEvents(claim, { type: "message", text: "noch eins" });
    expect((await h.quine.history.read(claim.run.id)).events).toHaveLength(count);
    const restarted = new RunHistory(h.dataDir, () => new Date(), { debug() {}, info() {}, warn() {}, error() {} }, 2048);
    restarted.append(claim.run.id, { type: "message", text: "nach dem Neustart" });
    const after = await restarted.read(claim.run.id);
    expect(after.events).toHaveLength(count);
    expect(after.truncated).toBe(true);
  });

  it("die Ereignisse eines Laufs bleiben getrennt von denen anderer Läufe", async () => {
    const h = await setup();
    const p = await h.project({ maxParallelRuns: 2 });
    await h.task(p.id, { title: "A" });
    await h.task(p.id, { title: "B" });
    const a = await h.claim({ kinds: ["plan"] });
    const b = await h.claim({ kinds: ["plan"] });
    await h.sendEvents(a, { type: "message", text: "von A" });
    await h.sendEvents(b, { type: "message", text: "von B" });
    expect((await h.quine.history.read(a?.run.id ?? "")).events.map((e) => (e.event.type === "message" ? e.event.text : ""))).toEqual(["von A"]);
    expect((await h.quine.history.read(b?.run.id ?? "")).events.map((e) => (e.event.type === "message" ? e.event.text : ""))).toEqual(["von B"]);
  });
});

describe("POST /api/tasks/:id/request-changes", () => {
  async function inReview(h: Harness, over: Record<string, unknown> = {}) {
    const p = await h.project({ automation: "autopilot", ...over });
    const t = await h.task(p.id, { title: "Login bauen", body: "mit E-Mail" });
    await h.queued(t.id);
    const claim = await h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein Build-Job");
    const done = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result: pushResult(t.id, { summary: "fertig" }) });
    expect(done.status).toBe(200);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    return t;
  }
  const ask = (h: Harness, id: string, body: unknown) => h.api<{ task: Task & { body: string }; prCommented: boolean; error?: { code: string } }>("POST", `/api/tasks/${id}/request-changes`, body);

  it.each([
    ["suggest", "planning"],
    ["semi-auto", "planning"],
    ["autopilot", "queued"],
  ])("Stufe %s: in-review → %s; der Kommentar steht im Text der Aufgabe und geht als PR-Kommentar raus", async (automation, target) => {
    const h = await setup();
    const t = await inReview(h, { automation });
    const r = await ask(h, t.id, { comment: "Bitte Tests für den Fehlerfall ergänzen" });
    expect(r.status).toBe(200);
    expect(r.json.task.status).toBe(target);
    expect(r.json.prCommented).toBe(true);
    expect(r.json.task.body).toContain("mit E-Mail");
    expect(r.json.task.body).toMatch(/Änderungswunsch \(\d{4}-\d\d-\d\dT[^)]+\): Bitte Tests für den Fehlerfall ergänzen$/);
    expect((await h.getTask(t.id)).body).toBe(r.json.task.body);
    expect(transitions(h.events, t.id).at(-1)).toBe(`changes-requested→${target}`);
    const comments = h.scm.calls.filter((c) => c["method"] === "comment");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ number: 1, repoUrl: "https://example.test/repo.git" });
    expect(String(comments[0]?.["body"])).toContain("Bitte Tests für den Fehlerfall ergänzen");
  });

  it("der Kommentar erreicht den nächsten Plan bzw. die nächste Umsetzung über den Text der Aufgabe (claim)", async () => {
    const h = await setup();
    const t = await inReview(h, { automation: "semi-auto" });
    await ask(h, t.id, { comment: "Bitte ohne Bibliothek X" });
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.task.id).toBe(t.id);
    expect(claim?.task.body).toContain("Bitte ohne Bibliothek X");
  });

  it("mehrere Änderungswünsche werden nacheinander angehängt", async () => {
    const h = await setup();
    const t = await inReview(h, { automation: "autopilot" });
    await ask(h, t.id, { comment: "erstens" });
    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(t.id) });
    const r = await ask(h, t.id, { comment: "zweitens" });
    expect(r.json.task.body.indexOf("erstens")).toBeGreaterThan(0);
    expect(r.json.task.body.indexOf("zweitens")).toBeGreaterThan(r.json.task.body.indexOf("erstens"));
  });

  it("ein Fehler beim PR-Kommentar lässt die Anfrage gelingen (prCommented: false)", async () => {
    const h = await setup();
    const t = await inReview(h);
    h.scm.commentError = "GitHub nicht erreichbar";
    const r = await ask(h, t.id, { comment: "bitte ändern" });
    expect(r.status).toBe(200);
    expect(r.json.prCommented).toBe(false);
    expect(r.json.task.status).toBe("queued");
  });

  it.each([
    ["ohne Kommentar", {}],
    ["leerer Kommentar", { comment: "   " }],
    ["unbekanntes Feld", { comment: "x", extra: 1 }],
  ])("%s: 400, nichts ändert sich", async (_label, body) => {
    const h = await setup();
    const t = await inReview(h);
    const r = await ask(h, t.id, body);
    expect(r.status).toBe(400);
    expect((await h.getTask(t.id)).status).toBe("in-review");
    expect(h.scm.calls.filter((c) => c["method"] === "comment")).toEqual([]);
  });

  it("unbekannte Aufgabe: 404", async () => {
    const h = await setup();
    expect((await ask(h, "gibt-es-nicht", { comment: "x" })).status).toBe(404);
  });

  it("in jedem anderen Zustand als in-review: 409, Text und Zustand bleiben, kein PR-Kommentar", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto", maxParallelRuns: 5 });
    const check = async (id: string, expected: string): Promise<void> => {
      const before = await h.getTask(id);
      expect(before.status).toBe(expected);
      const r = await ask(h, id, { comment: "bitte ändern" });
      expect([expected, r.status]).toEqual([expected, 409]);
      expect(await h.getTask(id)).toEqual(before);
    };
    const awaiting = await h.task(p.id);
    await h.planned(awaiting.id);
    await check(awaiting.id, "awaiting-approval");

    const running = await h.task(p.id);
    await h.queued(running.id);
    await h.claim({ kinds: ["build"] });
    await check(running.id, "running");

    const queued = await h.task(p.id);
    await h.queued(queued.id);
    await check(queued.id, "queued");

    const planning = await h.task(p.id);
    await check(planning.id, "planning");

    const cancelled = await h.task(p.id);
    await h.api("POST", `/api/tasks/${cancelled.id}/cancel`);
    await check(cancelled.id, "cancelled");

    const suggestProject = await h.project({ automation: "suggest" });
    const approved = await h.task(suggestProject.id);
    await h.queued(approved.id).catch(() => undefined);
    expect(h.scm.calls.filter((c) => c["method"] === "comment")).toEqual([]);
  });

  it("zu lange Kommentare (über 10 000 Zeichen): 400", async () => {
    const h = await setup();
    const t = await inReview(h);
    expect((await ask(h, t.id, { comment: "x".repeat(10_001) })).status).toBe(400);
  });
});

void sleep;
