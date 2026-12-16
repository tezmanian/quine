import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Task } from "@quine/plugin-sdk";
import { chatSetup, CHANNEL, type ChatEnv } from "./chat-helpers.js";
import { chatState, trackerState, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const tasksOf = (e: ChatEnv): Promise<Task[]> => e.h.quine.storage.tasks.list({ projectId: e.project.id });
const audit = async (e: ChatEnv, action = "chat") => (await e.h.quine.audit.list({ action }, { limit: 100 })).entries;
const sent = () => chatState().sent.map((s) => s.text);
const last = () => chatState().sent.at(-1);

/** Aufgabe aus dem Chat bis in die Rückfrage bzw. zum Plan bringen */
async function plan(h: Harness, result: Record<string, unknown>): Promise<void> {
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim) throw new Error("kein Plan-Job");
  const r = await h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
}
const questions = { questions: { questions: [{ number: 1, text: "Welche Datenbank?", options: ["SQLite"], assumption: "SQLite", requiresHuman: false }, { number: 2, text: "Wohin?", options: [], assumption: "", requiresHuman: false }] } };
const planResult = { plan: { summary: "Mach es", steps: ["a", "b"], files: ["src/a.ts"], tests: ["test/a.test.ts"] } };

/** Verweis der letzten Plan-Nachricht des Servers (Antworten darauf gelten für diesen Plan) */
const planMessage = (): string => `bot-${chatState().sent.findLastIndex((s) => s.text.includes("wartet auf Freigabe")) + 1}`;

/** Wartet, bis die Plan-Nachricht gesendet und dem Plan zugeordnet ist (die Zuordnung folgt dem Senden) */
async function planMessageLinked(e: ChatEnv): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Test greift auf interne Abhängigkeiten zu
  await vi.waitFor(async () => expect(await (e.h.quine.chat as any).deps.store.planOf("telegram", planMessage())).toBeDefined());
  return planMessage();
}

/** Eine Aufgabe, von bob (member) im freigeschalteten Kanal angelegt */
async function created(e: ChatEnv, who: { chat: string } = e.bob): Promise<{ task: Task; ref: string }> {
  const msg = await e.say(who, "@quine Baue eine Suche\nMit Filtern");
  const task = (await tasksOf(e))[0];
  if (!task) throw new Error("keine Aufgabe");
  return { task, ref: msg.ref };
}

describe("Standard aus", () => {
  it("ohne chat.enabled meldet sich der Server nirgends an und sendet nichts", async () => {
    const e = await chatSetup();
    await e.h.quine.chat.sync();
    expect(chatState().handler).toBeUndefined();
    expect(chatState().registrations).toBe(0);
    expect(chatState().sent).toEqual([]);
    expect(await e.h.quine.chat.anyEnabled()).toBe(false);
  });

  it("Einschalten meldet den Dienst an, Ausschalten wieder ab", async () => {
    const e = await chatSetup();
    await e.enable();
    expect(chatState().handler).toBeTypeOf("function");
    await e.h.api("PATCH", `/api/projects/${e.project.id}/settings`, { "chat.enabled": false });
    await e.h.quine.chat.sync();
    expect(chatState().handler).toBeUndefined();
  });

  it("ein Ereignis, das nach dem Abschalten noch ankommt, bewirkt nichts", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    const handler = chatState().handler!;
    await e.h.api("PATCH", `/api/projects/${e.project.id}/settings`, { "chat.enabled": false });
    await handler({ service: "telegram", id: "late", channel: CHANNEL, direct: false, sender: { id: e.bob.chat, name: "Bob", bot: false }, text: "@quine Etwas", ref: `${CHANNEL}:1` });
    expect(await tasksOf(e)).toEqual([]);
  });
});

describe("Aufgabe anlegen", () => {
  it("gebundener member legt im freigeschalteten Kanal eine Aufgabe an (source chat, createdBy, Bestätigung mit Link, Audit)", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    chatState().sent.length = 0;
    const msg = await e.say(e.bob, "@quine Baue eine Suche\nMit Filtern");
    const tasks = await tasksOf(e);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ title: "Baue eine Suche", source: { kind: "chat" }, createdBy: e.bob.id });
    expect(tasks[0]?.body).toContain("Mit Filtern");
    expect(last()).toMatchObject({ ref: msg.ref });
    expect(last()?.text).toContain(`/tasks/${tasks[0]?.id}`);
    expect(last()?.text.startsWith("Aufgabe angelegt:")).toBe(true); // Vertrag mit chat-slack (`CREATED_PREFIX`): diese Antwort ist dort der Bezug im Thread
    const entry = (await audit(e, "chat.task.create")).find((a) => a.result === "ok");
    expect(entry).toMatchObject({ actor: { kind: "chat", id: e.bob.id }, projectId: e.project.id, target: { type: "task", id: tasks[0]?.id } });
    expect(entry?.detail).not.toContain("Baue eine Suche"); // nur Längen, nie Text
  });

  it("auch mit /quine neu …, auch mit @botname (Absender: Mensch)", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "/quine neu Zweite Aufgabe");
    await e.say(e.bob, "/quine@meinbot neu Dritte");
    expect((await tasksOf(e)).map((t) => t.title).sort()).toEqual(["Dritte", "Zweite Aufgabe"]);
  });

  it("Nachrichten ohne Befehl und ohne Erwähnung bewirken nichts", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "Hallo zusammen, wer macht heute die Release-Notes?");
    await e.say(e.bob, "@quine");
    expect(await tasksOf(e)).toEqual([]);
  });

  it("nicht gebundenes Konto: nichts wird ausgelöst, genau ein Hinweis, Audit denied", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.say({ chat: "777" }, "@quine Tu etwas");
    await e.say({ chat: "777" }, "@quine Tu noch etwas");
    expect(await tasksOf(e)).toEqual([]);
    expect(sent().filter((t) => t.includes("nicht mit einem Quine-Benutzer verbunden"))).toHaveLength(1);
    const denied = (await audit(e, "chat.task.create")).filter((a) => a.result === "denied");
    expect(denied).toHaveLength(2);
    expect(denied[0]).toMatchObject({ actor: { kind: "chat", id: "telegram:777" }, code: "unbound" });
  });

  it("Gruppe: Absender und Kanal getrennt – ein Dritter im freigeschalteten Kanal löst nichts aus, auch wenn ein Gebundener dort schreibt", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say({ chat: "555" }, "@quine Fremde Aufgabe");
    expect(await tasksOf(e)).toEqual([]);
    await e.say(e.bob, "@quine Eigene Aufgabe");
    expect(await tasksOf(e)).toHaveLength(1);
  });

  it("nicht freigeschalteter Kanal wird still ignoriert (auch von Gebundenen)", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    chatState().sent.length = 0;
    await e.say(e.bob, "@quine Etwas", { channel: "-999" });
    expect(await tasksOf(e)).toEqual([]);
    expect(chatState().sent).toEqual([]);
  });

  it("Direktnachricht bei Standard aus ignoriert; mit chat.directMessages geht sie", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Per DM", { direct: true, channel: e.bob.chat });
    expect(await tasksOf(e)).toEqual([]);
    await e.h.api("PATCH", `/api/projects/${e.project.id}/settings`, { "chat.directMessages": true });
    await e.say(e.bob, "@quine Per DM", { direct: true, channel: e.bob.chat });
    expect((await tasksOf(e)).map((t) => t.title)).toEqual(["Per DM"]);
  });

  it("Rechte wie in der Web-UI: viewer darf nicht anlegen, gesperrter Benutzer nichts; je mit Audit denied", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.carol);
    await e.bind(e.bob);
    await e.say(e.carol, "@quine Etwas");
    await e.h.quine.storage.auth?.users.update(e.bob.id, { disabled: true });
    await e.say(e.bob, "@quine Etwas anderes");
    expect(await tasksOf(e)).toEqual([]);
    const denied = (await audit(e, "chat.task.create")).filter((a) => a.result === "denied");
    expect(denied.map((a) => a.actor.id).sort()).toEqual([e.bob.id, e.carol.id].sort());
    expect(sent().filter((t) => t.includes("fehlt dir das Recht"))).toHaveLength(2);
  });

  it("Projektrolle none verbietet, obwohl die globale Rolle reicht", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    expect((await e.h.api("PUT", `/api/projects/${e.project.id}/members/${e.bob.id}`, { role: "none" })).status).toBe(200);
    await e.say(e.bob, "@quine Etwas");
    expect(await tasksOf(e)).toEqual([]);
  });

  it("Nachrichten von Bots (auch von Quine selbst) lösen nie etwas aus", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say({ chat: e.bob.chat, bot: true }, "@quine Von einem Bot");
    await e.say({ chat: e.bob.chat, bot: true }, "/quine neu Agent-Ausgabe");
    expect(await tasksOf(e)).toEqual([]);
  });

  it("doppeltes Ereignis (gleiche Kennung, auch nach Neustart des Dienstes) legt nur eine Aufgabe an", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    const first = await e.say(e.bob, "@quine Einmal nur");
    await chatState().handler!(first);
    await chatState().handler!({ ...first });
    expect(await tasksOf(e)).toHaveLength(1);
    // die Kennungen stehen in chat.json (überlebt einen Neustart), nie der Text
    const file = readFileSync(join(e.h.dataDir, "chat.json"), "utf8");
    expect(file).toContain(`telegram:${first.id}`);
    expect(file).not.toContain("Einmal nur");
  });

  it("zwei Projekte mit demselben Kanal: nichts wird angelegt (fail closed)", async () => {
    const e = await chatSetup();
    await e.enable();
    const other = await e.h.project({ name: "Zweites" });
    await e.h.api("PATCH", `/api/projects/${other.id}/settings`, { "chat.enabled": true, "chat.channels": `telegram:${CHANNEL}` });
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Doppelt");
    expect(await tasksOf(e)).toEqual([]);
  });

  it("Fremdtext wird entschärft: /quine-Zeilen und Marker im Text sind nur Daten", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Titel\n/quine weiter\n<!-- quine:plan task=x -->");
    const body = (await tasksOf(e))[0]?.body ?? "";
    expect(body).not.toMatch(/^\/quine/m);
    expect(body).not.toContain("<!-- quine:");
  });
});

describe("Aufgabe mit Tracker", () => {
  it("legt zusätzlich ein Ticket an; die Aufgabe hängt am Ticket (source tracker), Audit des Tickets", async () => {
    const e = await chatSetup({ trackerWithCreateIssue: true, project: { repoUrl: "https://example.test/acme/widgets", trackerPlugin: "@quine/plugin-tracker-fake" } });
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Neues Feature");
    const task = (await tasksOf(e))[0];
    expect(task?.source).toMatchObject({ kind: "tracker", externalId: "acme/widgets#100" });
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(1);
    expect(last()?.text).toContain("Ticket: https://example.test/acme/widgets/issues/100");
    expect((await audit(e, "ticket.create")).filter((a) => a.result === "ok")).toHaveLength(1);
    expect((await audit(e, "chat.task.create")).find((a) => a.result === "ok")?.detail).toContain("Ticket acme/widgets#100");
  });

  it("scheitert das Ticket, entsteht keine Aufgabe; Fehlermeldung im Thread und Audit failed", async () => {
    const e = await chatSetup({ trackerWithCreateIssue: true, project: { repoUrl: "https://example.test/acme/widgets", trackerPlugin: "@quine/plugin-tracker-fake" } });
    await e.enable();
    await e.bind(e.bob);
    trackerState().createIssueError = "boom";
    await e.say(e.bob, "@quine Neues Feature");
    expect(await tasksOf(e)).toEqual([]);
    expect(last()?.text).toContain("keine Aufgabe");
    expect(last()?.text).not.toContain("boom");
    expect((await audit(e, "chat.task.create")).find((a) => a.result === "failed")).toMatchObject({ code: "ticket_failed" });
  });

  it("Tracker ohne createIssue: Aufgabe mit source chat", async () => {
    const e = await chatSetup({ project: { repoUrl: "https://example.test/acme/widgets", trackerPlugin: "@quine/plugin-tracker-fake" } });
    await e.enable();
    await e.bind(e.bob);
    await e.say(e.bob, "@quine Ohne Ticket");
    expect((await tasksOf(e))[0]?.source).toEqual({ kind: "chat" });
  });
});

describe("Thread: Antworten und Entscheidungen", () => {
  it("Rückfrage geht in den Thread; Antworten „1: …“ zählen wie Ticket-Antworten (task.answer), danach plant Quine weiter", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    const { task, ref } = await created(e);
    chatState().sent.length = 0;
    await plan(e.h, questions);
    await vi.waitFor(() => expect(sent().some((t) => t.includes("Welche Datenbank?"))).toBe(true));
    const ask = last();
    expect(ask).toMatchObject({ ref });
    expect(ask?.text).toContain("1. Welche Datenbank?");
    expect((await e.h.getTask(task.id)).status).toBe("waiting-for-info");
    // Antwort als Antwort auf die Nachricht des Bots (bot-N)
    const botRef = `bot-${chatState().sent.length}`;
    await e.say(e.bob, "1: SQLite\n2: nach Norden", { replyTo: botRef });
    expect((await e.h.getTask(task.id)).status).not.toBe("waiting-for-info");
    const view = await e.h.quine.clarifications.view(task);
    expect(view?.history[0]?.answers.map((a) => a.text)).toEqual(["SQLite", "nach Norden"]);
    expect(last()?.text).toContain("Antwort ist angekommen");
    const entry = (await audit(e, "chat.answer")).find((a) => a.result === "ok");
    expect(entry).toMatchObject({ actor: { kind: "chat", id: e.bob.id }, target: { id: task.id } });
  });

  it("unbekannte Fragennummer: 400-Meldung im Thread, nichts gespeichert; viewer darf nicht antworten", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.bind(e.carol);
    const { task, ref } = await created(e);
    await plan(e.h, questions);
    await vi.waitFor(async () => expect((await e.h.getTask(task.id)).status).toBe("waiting-for-info"));
    await e.say(e.bob, "7: Quatsch", { replyTo: ref });
    expect(last()?.text).toContain("Frage 7");
    expect((await audit(e, "chat.answer")).find((a) => a.result === "failed")).toMatchObject({ code: "unknown_question" });
    await e.say(e.carol, "1: SQLite", { replyTo: ref });
    expect((await audit(e, "chat.answer")).find((a) => a.result === "denied")).toMatchObject({ actor: { id: e.carol.id } });
    expect((await e.h.getTask(task.id)).status).toBe("waiting-for-info");
  });

  it("Plan geht als Kurzfassung mit Link in den Thread; „freigeben“ braucht plan.approve (member nein, maintainer ja)", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    await e.bind(e.dave);
    const { task, ref } = await created(e);
    chatState().sent.length = 0;
    await plan(e.h, planResult);
    await vi.waitFor(() => expect(sent().some((t) => t.includes("wartet auf Freigabe"))).toBe(true));
    expect(last()?.text).toContain("Mach es");
    expect(last()?.text).toContain(`/tasks/${task.id}`);
    expect(last()?.text).not.toContain("src/a.ts"); // keine Dateilisten, Diffs oder Logs
    const pm = await planMessageLinked(e);
    expect(ref).not.toBe(pm);
    await e.say(e.bob, "freigeben", { replyTo: pm });
    expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval");
    expect((await audit(e, "chat.plan.approve")).find((a) => a.result === "denied")).toMatchObject({ code: "forbidden" });
    await e.say(e.dave, "freigeben Sieht gut aus", { replyTo: pm });
    expect((await e.h.getTask(task.id)).status).not.toBe("awaiting-approval");
    const plans = await e.h.quine.storage.plans.list({ taskId: task.id });
    expect(plans[0]?.approval).toMatchObject({ decision: "approved", by: e.dave.id, comment: "Sieht gut aus" });
    expect((await audit(e, "chat.plan.approve")).find((a) => a.result === "ok")).toMatchObject({ actor: { id: e.dave.id } });
  });

  it("„ablehnen <Grund>“ lehnt ab und plant neu; ohne Grund nur ein Hinweis (Audit denied)", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.dave);
    await e.bind(e.bob);
    const { task, ref } = await created(e);
    await plan(e.h, planResult);
    await vi.waitFor(async () => expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval"));
    const pm = await planMessageLinked(e);
    await e.say(e.dave, "ablehnen",{ replyTo: pm });
    expect(last()?.text).toContain("mit Grund");
    expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval");
    expect((await audit(e, "chat.plan.reject")).find((a) => a.result === "denied")).toMatchObject({ code: "reason_missing" });
    await e.say(e.dave, "ablehnen Zu groß, bitte teilen", { replyTo: pm });
    const plans = await e.h.quine.storage.plans.list({ taskId: task.id });
    expect(plans[0]?.approval).toMatchObject({ decision: "rejected", comment: "Zu groß, bitte teilen" });
    expect((await e.h.getTask(task.id)).status).toBe("planning");
    expect((await audit(e, "chat.plan.reject")).find((a) => a.result === "ok")).toBeDefined();
  });

  it("Button „Freigeben“ (falls der Dienst Buttons kann) wirkt wie das Wort; „Ablehnen“ ohne Grund nur mit Hinweis", async () => {
    const e = await chatSetup();
    chatState().buttons = true;
    await e.enable();
    await e.bind(e.dave);
    await e.bind(e.bob);
    const { task } = await created(e);
    await plan(e.h, planResult);
    await vi.waitFor(() => expect(last()?.buttons).toEqual([{ id: "approve", label: "Freigeben" }, { id: "reject", label: "Ablehnen" }]));
    const buttonRef = await planMessageLinked(e);
    await e.say(e.dave, "", { button: "reject", ref: buttonRef, replyTo: undefined });
    expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval");
    await e.say(e.dave, "", { button: "approve", ref: buttonRef });
    expect((await e.h.getTask(task.id)).status).not.toBe("awaiting-approval");
  });

  it("falscher Status: Hinweis statt Wirkung; Antworten von Fremden und aus anderem Kanal bewirken nichts", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.dave);
    const { task, ref } = await created(e, e.dave);
    await e.say(e.dave, "freigeben", { replyTo: ref });
    expect(last()?.text).toContain("keinen Plan");
    await e.say({ chat: "555" }, "freigeben", { replyTo: ref });
    await e.say(e.dave, "freigeben", { replyTo: ref, channel: "-999" });
    expect((await audit(e, "chat.plan.approve")).filter((a) => a.result === "failed")).toHaveLength(1);
    expect((await e.h.getTask(task.id)).status).not.toBe("approved");
  });

  it("chat.events = needs-you: Status wie „erledigt“ gehen nicht in den Thread, Rückfragen schon; off: nichts", async () => {
    const e = await chatSetup();
    await e.enable({ "chat.events": "needs-you" });
    await e.bind(e.bob);
    const { task } = await created(e);
    chatState().sent.length = 0;
    await e.h.api("POST", `/api/tasks/${task.id}/cancel`);
    await e.h.quine.chat.handleEvent({ type: "task.status", taskId: task.id, status: "cancelled", via: "cancel" } as never);
    expect(chatState().sent).toEqual([]);
    await plan(e.h, planResult).catch(() => undefined);
    await e.h.api("PATCH", `/api/projects/${e.project.id}/settings`, { "chat.events": "all" });
    await e.h.quine.chat.handleEvent({ type: "task.status", taskId: task.id, status: "failed", via: "fail" } as never);
    expect(last()?.text).toContain("gescheitert");
    await e.h.api("PATCH", `/api/projects/${e.project.id}/settings`, { "chat.events": "off" });
    chatState().sent.length = 0;
    await e.h.quine.chat.handleEvent({ type: "task.status", taskId: task.id, status: "done", via: "merged" } as never);
    expect(chatState().sent).toEqual([]);
  });

  it("ein Fehler beim Senden blockiert nie den Ablauf (reportError, Aufgabe entsteht trotzdem)", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    chatState().replyError = "Dienst nicht erreichbar";
    await e.say(e.bob, "@quine Trotzdem");
    expect(await tasksOf(e)).toHaveLength(1);
  });
});

describe("Grenzen: kein Merge, kein Push, keine Einstellungen", () => {
  it("Befehle dafür gibt es nicht: weder im Thread noch ohne", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.ada);
    const { task, ref } = await created(e, e.ada);
    const before = JSON.stringify(await e.h.api("GET", `/api/projects/${e.project.id}/settings`));
    for (const text of ["merge", "/quine merge", "@quine merge die Aufgabe", "push", "einstellungen chat.enabled=false"]) await e.say(e.ada, text, { replyTo: ref });
    expect(JSON.stringify(await e.h.api("GET", `/api/projects/${e.project.id}/settings`))).toBe(before);
    expect(e.h.scm.calls.filter((c) => /merge|push/i.test(String(c["method"])))).toEqual([]);
    expect((await e.h.getTask(task.id)).status).not.toBe("done");
    expect(existsSync(join(e.h.dataDir, "chat.json"))).toBe(true);
  });
});

/** Zugriff auf die Abhängigkeiten des Dienstes, um Fehler an einzelnen Stellen auszulösen */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- nur im Test: private Abhängigkeiten
const depsOf = (e: ChatEnv): any => (e.h.quine.chat as any).deps;
const trackerProject = { repoUrl: "https://example.test/acme/widgets", trackerPlugin: "@quine/plugin-tracker-fake" };

describe("Fehler gehen bis zum Dienst; Ereignis gilt erst nach Erfolg als verarbeitet", () => {
  it("Fehler in listProjects, Store oder resolve wirft aus dem Handler; die erneute Zustellung wird verarbeitet", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    const cases: [string, () => { mockRestore(): void }][] = [
      ["listProjects", () => vi.spyOn(e.h.quine.storage.projects, "list").mockRejectedValueOnce(new Error("db"))],
      ["store", () => vi.spyOn(depsOf(e).store, "begin").mockRejectedValueOnce(new Error("store"))],
      ["resolve", () => vi.spyOn(depsOf(e).accounts, "resolve").mockRejectedValueOnce(new Error("resolve"))],
    ];
    for (const [name, fail] of cases) {
      const spy = fail();
      const event = { service: "telegram", id: `err-${name}`, channel: CHANNEL, direct: false, sender: { id: e.bob.chat, name: "Bob", bot: false }, text: `@quine Aufgabe ${name}`, ref: `${CHANNEL}:${name.length}` };
      await expect(chatState().handler!(event)).rejects.toThrow();
      spy.mockRestore();
      expect(await tasksOf(e)).toHaveLength(cases.findIndex(([n]) => n === name));
      await chatState().handler!(event); // Wiederholung
      expect(await tasksOf(e)).toHaveLength(cases.findIndex(([n]) => n === name) + 1);
      await chatState().handler!(event); // nach Erfolg verworfen
      expect(await tasksOf(e)).toHaveLength(cases.findIndex(([n]) => n === name) + 1);
    }
  });

  it("parallele doppelte Zustellung wird nur einmal verarbeitet", async () => {
    const e = await chatSetup();
    await e.enable();
    await e.bind(e.bob);
    const event = { service: "telegram", id: "par", channel: CHANNEL, direct: false, sender: { id: e.bob.chat, name: "Bob", bot: false }, text: "@quine Parallel", ref: `${CHANNEL}:7` };
    await Promise.all([chatState().handler!(event), chatState().handler!({ ...event })]);
    expect(await tasksOf(e)).toHaveLength(1);
  });

  it("Fehler nach dem Anlegen von Ticket und Aufgabe: Wiederholung legt genau eine Aufgabe und ein Ticket an", async () => {
    const e = await chatSetup({ trackerWithCreateIssue: true, project: trackerProject });
    await e.enable();
    await e.bind(e.bob);
    const event = { service: "telegram", id: "retry1", channel: CHANNEL, direct: false, sender: { id: e.bob.chat, name: "Bob", bot: false }, text: "@quine Neues Feature", ref: `${CHANNEL}:8` };
    // 1. Aufgabe scheitert nach createIssue
    const uow = vi.spyOn(depsOf(e).uow, "run").mockRejectedValueOnce(new Error("uow"));
    await expect(chatState().handler!(event)).rejects.toThrow("uow");
    uow.mockRestore();
    expect(await tasksOf(e)).toEqual([]);
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(1);
    await chatState().handler!(event);
    expect(await tasksOf(e)).toHaveLength(1);
    expect((await tasksOf(e))[0]?.source).toMatchObject({ kind: "tracker", externalId: "acme/widgets#100" });
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(1);
    // 2. Verknüpfung scheitert nach dem Anlegen der Aufgabe
    const event2 = { ...event, id: "retry2", ref: `${CHANNEL}:9`, text: "@quine Zweites Feature" };
    const link = vi.spyOn(depsOf(e).store, "link").mockRejectedValueOnce(new Error("link"));
    await chatState().handler!(event2); // wirft nicht: nach der Anlage keine Wiederholung
    link.mockRestore();
    expect(await tasksOf(e)).toHaveLength(2);
    await chatState().handler!(event2);
    expect(await tasksOf(e)).toHaveLength(2);
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(2);
    expect(trackerState().issues).toHaveLength(2);
  });

  it("scheitert das Speichern des Fortschritts (setProgress), entsteht nie ein zweites Ticket oder eine zweite Aufgabe", async () => {
    const e = await chatSetup({ trackerWithCreateIssue: true, project: trackerProject });
    await e.enable();
    await e.bind(e.bob);
    const event = { service: "telegram", id: "prog1", channel: CHANNEL, direct: false, sender: { id: e.bob.chat, name: "Bob", bot: false }, text: "@quine Drittes Feature", ref: `${CHANNEL}:10` };
    const progress = vi.spyOn(depsOf(e).store, "setProgress").mockRejectedValue(new Error("disk"));
    const link = vi.spyOn(depsOf(e).store, "link").mockRejectedValueOnce(new Error("link"));
    await chatState().handler!(event); // wirft nicht
    progress.mockRestore();
    link.mockRestore();
    await chatState().handler!(event);
    expect(await tasksOf(e)).toHaveLength(1);
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(1);
    // Anlage der Aufgabe scheitert, nachdem das Ticket entstand und der Fortschritt nicht gespeichert wurde: nicht wiederholen
    const event2 = { ...event, id: "prog2", ref: `${CHANNEL}:11`, text: "@quine Viertes Feature" };
    const p2 = vi.spyOn(depsOf(e).store, "setProgress").mockRejectedValue(new Error("disk"));
    const uow = vi.spyOn(depsOf(e).uow, "run").mockRejectedValueOnce(new Error("uow"));
    await chatState().handler!(event2);
    p2.mockRestore();
    uow.mockRestore();
    await chatState().handler!(event2);
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(2);
    expect(await tasksOf(e)).toHaveLength(1);
  });
});

describe("Tracker: Fähigkeitsprobe", () => {
  it("wirft capabilities (z. B. Ratenlimit), entsteht keine Aufgabe: Meldung im Thread, Audit ticket_failed, kein createIssue", async () => {
    const e = await chatSetup({ trackerWithCreateIssue: true, project: trackerProject });
    await e.enable();
    await e.bind(e.bob);
    trackerState().capabilitiesError = "rate limit";
    await e.say(e.bob, "@quine Neues Feature");
    expect(await tasksOf(e)).toEqual([]);
    expect(last()?.text).toContain("keine Aufgabe");
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(0);
    expect((await audit(e, "chat.task.create")).find((a) => a.result === "failed")).toMatchObject({ code: "ticket_failed" });
  });

  it("meldet der Tracker createIssue: false, entsteht die Aufgabe mit source chat", async () => {
    const e = await chatSetup({ trackerWithCreateIssue: true, project: trackerProject });
    await e.enable();
    await e.bind(e.bob);
    trackerState().noCreateIssueCapability = true;
    await e.say(e.bob, "@quine Ohne Ticket");
    expect((await tasksOf(e))[0]?.source).toEqual({ kind: "chat" });
    expect(trackerState().calls.filter((c) => c["method"] === "createIssue")).toHaveLength(0);
  });
});

describe("Plan-Bindung der Freigabe", () => {
  /** Aufgabe bis zum ersten Plan; liefert die Plan-Nachricht */
  async function planned(e: ChatEnv): Promise<{ task: Task; ref: string; first: string }> {
    await e.bind(e.dave);
    await e.bind(e.bob);
    const { task, ref } = await created(e);
    await plan(e.h, planResult);
    await vi.waitFor(() => expect(sent().some((t) => t.includes("wartet auf Freigabe"))).toBe(true));
    await vi.waitFor(async () => expect(await depsOf(e).store.planOf("telegram", planMessage())).toBeDefined());
    return { task, ref, first: planMessage() };
  }

  it("alte Plan-Nachricht nach Ablehnung und Neuplanung: Wort und Button geben nichts frei; die neueste Nachricht schon", async () => {
    const e = await chatSetup();
    chatState().buttons = true;
    await e.enable();
    const { task, first } = await planned(e);
    await e.say(e.dave, "ablehnen Zu groß", { replyTo: first });
    await vi.waitFor(async () => expect((await e.h.getTask(task.id)).status).toBe("planning"));
    await plan(e.h, planResult);
    await vi.waitFor(async () => expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval"));
    await vi.waitFor(() => expect(planMessage()).not.toBe(first));
    const second = planMessage();
    await vi.waitFor(async () => expect(await depsOf(e).store.planOf("telegram", second)).toBeDefined());
    await e.say(e.dave, "", { button: "approve", ref: first, replyTo: undefined });
    expect(last()?.text).toContain("nicht mehr aktuell");
    await e.say(e.dave, "freigeben", { replyTo: first });
    expect(last()?.text).toContain("nicht mehr aktuell");
    expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval");
    const stale = (await audit(e, "chat.plan.approve")).filter((a) => a.result === "failed" && a.code === "invalid_state");
    expect(stale).toHaveLength(2);
    expect(stale[0]?.detail).toBe("Plan veraltet");
    await e.say(e.dave, "", { button: "approve", ref: second, replyTo: undefined });
    expect((await e.h.getTask(task.id)).status).not.toBe("awaiting-approval");
    const plans = await e.h.quine.storage.plans.list({ taskId: task.id });
    expect(plans.at(-1)?.approval).toMatchObject({ decision: "approved", by: e.dave.id });
  });

  it("Antwort auf eine Nachricht ohne Plan-Bindung (Aufgaben-Nachricht, Bestätigung) gibt nichts frei", async () => {
    const e = await chatSetup();
    await e.enable();
    const { task, ref } = await planned(e);
    await e.say(e.dave, "freigeben", { replyTo: ref });
    expect(last()?.text).toContain("nicht mehr aktuell");
    await e.say(e.dave, "freigeben"); // ohne Bezug: kein Thread, nichts passiert
    expect((await e.h.getTask(task.id)).status).toBe("awaiting-approval");
  });
});

describe("Kanal-Zuordnung (Matrix)", () => {
  const ROOM = "!abc:example.org";

  async function matrix(): Promise<ChatEnv> {
    const e = await chatSetup({ service: "matrix" });
    await e.enable();
    await e.bind(e.bob);
    chatState().sent.length = 0;
    return e;
  }

  it("ein Ereignis aus genau diesem Raum legt dort eine Aufgabe an", async () => {
    const e = await matrix();
    await e.say(e.bob, "@quine Aus dem Raum");
    expect((await tasksOf(e)).map((t) => t.title)).toEqual(["Aus dem Raum"]);
  });

  it("ähnliche Räume und Direktnachrichten legen nichts an und senden nichts", async () => {
    const e = await matrix();
    for (const channel of ["!abd:example.org", "!ABC:example.org", "!abc:example.org2", "!abc:example.org:8448", "!abc:example.or", ROOM.toUpperCase()]) {
      await e.say(e.bob, "@quine Fremd", { channel });
    }
    await e.say(e.bob, "@quine Per DM", { direct: true, channel: ROOM });
    expect(await tasksOf(e)).toEqual([]);
    expect(chatState().sent).toEqual([]);
  });

  it("zwei Projekte mit je einem Raum bekommen nur die Aufgaben ihres Raums", async () => {
    const e = await matrix();
    const other = await e.h.project({ name: "Zweites" });
    const r = await e.h.api("PATCH", `/api/projects/${other.id}/settings`, { "chat.enabled": true, "chat.channels": "matrix:!xyz:example.org" });
    expect(r.status).toBe(200);
    await e.h.quine.chat.sync();
    await e.say(e.bob, "@quine Für A");
    await e.say(e.bob, "@quine Für B", { channel: "!xyz:example.org" });
    expect((await tasksOf(e)).map((t) => t.title)).toEqual(["Für A"]);
    expect((await e.h.quine.storage.tasks.list({ projectId: other.id })).map((t) => t.title)).toEqual(["Für B"]);
  });

  it("ein Telegram-Ereignis mit derselben Kennung wird nicht dem Matrix-Kanal zugeordnet (Schlüssel telegram:!abc:example.org)", async () => {
    const e = await chatSetup();
    await e.enable({ "chat.channels": `matrix:${ROOM}` });
    await e.bind(e.bob);
    chatState().sent.length = 0;
    await e.say(e.bob, "@quine Von Telegram", { channel: ROOM });
    expect(await tasksOf(e)).toEqual([]);
    expect(chatState().sent).toEqual([]);
  });

  it("eine Thread-Antwort aus einem fremden Raum bewirkt nichts", async () => {
    const e = await matrix();
    const msg = await e.say(e.bob, "@quine Aufgabe");
    const [task] = await tasksOf(e);
    chatState().sent.length = 0;
    await e.say(e.bob, "freigeben", { replyTo: msg.ref, channel: "!abd:example.org" });
    expect(task).toBeDefined();
    expect(chatState().sent).toEqual([]);
    expect(await tasksOf(e)).toHaveLength(1);
  });
});
