import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TASK_STATUSES } from "@quine/core";
import type { Logger, Project, Task } from "@quine/plugin-sdk";
import { MAX_ISSUE_BODY, TRUNCATED_NOTE, priorityFromLabels, taskFromIssue, trackerProjectFromRepoUrl } from "../src/intake.js";
import { latestTaskFor, mapBlockers } from "../src/dependencies.js";
import { pullRequestTitle } from "../src/pull-requests.js";
import { TicketStatusSync } from "../src/ticket-status-sync.js";
import { MAX_REASON, approvalNote, hasQuineMarker, latestAddedBy, latestAddedAfter, mayDecide, parseApprovers, parseRequesters, pickDecision, rejectionReason, statusLabelMatches } from "../src/ticket-decision.js";
import { ofType, pushResult, setup, setupShared, sleep, tempDir, type FakeIssue, type Harness } from "./helpers.js";

const TRACKER = "@quine/plugin-tracker-fake";
const REPO = "https://example.test/acme/widgets";

const issue = (n: number, over: Partial<FakeIssue> = {}): FakeIssue => ({
  project: "acme/widgets",
  externalId: `acme/widgets#${n}`,
  url: `https://example.test/acme/widgets/issues/${n}`,
  title: `Titel ${n}`,
  body: `Text ${n}`,
  labels: ["quine"],
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

const trackerProject = (h: Harness, over: Record<string, unknown> = {}): Promise<Project> =>
  h.project({ repoUrl: REPO, trackerPlugin: TRACKER, ...over });
const tasksOf = (h: Harness, projectId: string): Promise<Task[]> => h.quine.storage.tasks.list({ projectId });
const listCalls = (h: Harness) => h.tracker.calls.filter((c) => c["method"] === "listIssues");
const callsOf = (h: Harness, method: string) => h.tracker.calls.filter((c) => c["method"] === method);
const errors = (h: Harness) => ofType(h.events, "server.error").filter((e) => e.source === "intake");
/** Alles abwarten, was nach einer Statusänderung an den Tracker geht. */
const settle = (h: Harness): Promise<void> => h.quine.intake.idle();
const bodies = (h: Harness): string[] => callsOf(h, "comment").map((c) => String(c["body"]));
const planId = async (h: Harness, taskId: string): Promise<string> => {
  const id = (await h.quine.storage.plans.list({ taskId })).at(-1)?.id;
  if (!id) throw new Error("kein Plan");
  return id;
};

describe("Ticket-Annahme: neue Issues", () => {
  it("legt je Issue genau eine Aufgabe an (Quelle, erste Zeile als Titel, Text als Beschreibung); zweimal abfragen legt keine zweite an", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(7, { title: "Login bauen\nmit E-Mail und Passwort", body: "Bitte mit Zwei-Faktor." }));

    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();

    const tasks = await tasksOf(h, p.id);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      title: "Login bauen",
      body: "mit E-Mail und Passwort\n\nBitte mit Zwei-Faktor.",
      source: { kind: "tracker", externalId: "acme/widgets#7", url: "https://example.test/acme/widgets/issues/7" },
      status: "planning",
    });
    expect(ofType(h.events, "task.created")).toHaveLength(1);
    expect(errors(h)).toEqual([]);
  });

  it("Label und Tracker-Projekt (owner/name aus repoUrl) kommen vom Projekt", async () => {
    const h = await setup();
    await trackerProject(h, { intakeLabel: "bitte", repoUrl: `${REPO}.git` });
    await h.quine.intake.pollOnce();
    expect(listCalls(h)[0]?.["query"]).toEqual({ project: "acme/widgets", label: "bitte" });
  });

  it("Standard-Label ist quine; Issues ohne das Label kommen nicht an", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    expect(p.intakeLabel).toBe("quine");
    h.tracker.issues.push(issue(1), issue(2, { labels: ["bug"] }));
    await h.quine.intake.pollOnce();
    expect((await tasksOf(h, p.id)).map((t) => t.source.externalId)).toEqual(["acme/widgets#1"]);
  });

  it("zwei Durchläufe gleichzeitig fassen sich zusammen", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await Promise.all([h.quine.intake.pollOnce(), h.quine.intake.pollOnce(), h.quine.intake.pollOnce()]);
    expect(await tasksOf(h, p.id)).toHaveLength(1);
    expect(listCalls(h)).toHaveLength(1);
  });

  it("langer Issue-Text wird auf 20000 Zeichen gekürzt, mit Hinweis", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1, { body: "x".repeat(MAX_ISSUE_BODY + 500) }));
    await h.quine.intake.pollOnce();
    const body = (await tasksOf(h, p.id))[0]?.body ?? "";
    expect(body).toBe(`${"x".repeat(MAX_ISSUE_BODY)}\n\n${TRUNCATED_NOTE}`);
    expect(taskFromIssue({ externalId: "a/b#1", title: "t", body: "x".repeat(MAX_ISSUE_BODY) }).body).toBe("x".repeat(MAX_ISSUE_BODY));
    expect(TRUNCATED_NOTE).toBe("[gekürzt, vollständiger Text im Issue]");
  });

  it("leerer Titel: Ersatztitel aus der externalId", () => {
    expect(taskFromIssue({ externalId: "a/b#3", title: "  ", body: "x" }).title).toBe("Issue a/b#3");
  });

  it("Aufgaben aus dem Tracker brauchen auch im Autopilot die Freigabe des Plans (wie semi-auto); Chat-Aufgaben nicht", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "autopilot" });
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    const [fromIssue] = await tasksOf(h, p.id);
    const chat = await h.task(p.id, { title: "Chat-Aufgabe" });

    const first = await h.claim({ kinds: ["plan"] });
    expect(first?.task.id).toBe(fromIssue?.id);
    await h.worker(`/jobs/${first?.job.id}/complete`, { lockToken: first?.job.lockToken, result: { plan: { summary: "Plan", steps: ["a"], files: [], tests: [] } } });
    expect((await h.getTask(fromIssue?.id ?? "")).status).toBe("awaiting-approval");

    await h.planned(chat.id);
    expect((await h.getTask(chat.id)).status).toBe("queued");

    const [plan] = await h.quine.storage.plans.list({ taskId: fromIssue?.id ?? "" });
    expect(plan?.approval).toBeUndefined();
    expect((await h.api("POST", `/api/plans/${plan?.id}/approve`, {})).status).toBe(200);
    expect((await h.getTask(fromIssue?.id ?? "")).status).toBe("queued");
  });
});

describe("Ticket-Annahme: keine Doppelten nach Neustart, since", () => {
  it("zweite Instanz auf demselben Datenordner und derselben Datenbank holt dasselbe Issue erneut, legt aber nichts doppelt an", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const p = await trackerProject(h1);
    h1.tracker.issues.push(issue(1));
    await h1.quine.intake.pollOnce();
    expect(await tasksOf(h1, p.id)).toHaveLength(1);
    await h1.quine.close();

    // ohne since (Zustandsdatei weg): das Issue kommt wieder, die Aufgabe nicht
    writeFileSync(join(dataDir, "intake.json"), "{}");
    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1));
    await h2.quine.intake.pollOnce();
    expect("since" in (listCalls(h2)[0]?.["query"] as object)).toBe(false);
    expect(callsOf(h2, "listIssues")).toHaveLength(1);
    expect(await tasksOf(h2, p.id)).toHaveLength(1);
  });

  it("since: erster Aufruf ohne, zweiter mit dem Zeitpunkt VOR dem ersten Aufruf; bei Fehler bleibt es; überlebt den Neustart", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    let clock = Date.parse("2026-12-07T10:00:00.000Z");
    const now = (): Date => new Date(clock);
    const h = await setup({ config, now });
    await trackerProject(h);
    h.tracker.issues.push(issue(1));

    await h.quine.intake.pollOnce();
    clock += 120_000;
    await h.quine.intake.pollOnce();
    expect(listCalls(h).map((c) => c["query"])).toEqual([
      { project: "acme/widgets", label: "quine" },
      { project: "acme/widgets", label: "quine", since: "2026-12-07T10:00:00.000Z" },
    ]);

    // Fehler: since bleibt bei 10:02
    h.tracker.listError = "HTTP 403";
    clock += 120_000;
    await h.quine.intake.pollOnce();
    h.tracker.listError = undefined;
    clock += 120_000;
    await h.quine.intake.pollOnce();
    expect(listCalls(h).slice(2).map((c) => (c["query"] as { since?: string }).since)).toEqual(["2026-12-07T10:02:00.000Z", "2026-12-07T10:02:00.000Z"]);
    expect(JSON.parse(readFileSync(join(dataDir, "intake.json"), "utf8")).since).toEqual({ [(await h.quine.storage.projects.list())[0]?.id ?? ""]: "2026-12-07T10:06:00.000Z" });
    await h.quine.close();

    const h2 = await setup({ config, now });
    clock += 120_000;
    await h2.quine.intake.pollOnce();
    // Nach dem Neustart läuft sofort ein voller Abgleich (ohne since); since bleibt in der Datei.
    expect((listCalls(h2)[0]?.["query"] as { since?: string }).since).toBeUndefined();
  });

  it("ein Issue, dessen Aufgabe nicht angelegt werden kann, lässt since stehen; die anderen Issues kommen trotzdem an", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1), issue(2));
    const real = h.quine.tasks.createTaskFrom.bind(h.quine.tasks);
    let first = true;
    h.quine.tasks.createTaskFrom = (async (...args: Parameters<typeof real>) => {
      if (first) {
        first = false;
        throw new Error("Datenbank gesperrt");
      }
      return real(...args);
    }) as typeof real;
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(1);
    expect(await tasksOf(h, p.id)).toHaveLength(1);
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, p.id)).toHaveLength(2);
    expect((listCalls(h)[1]?.["query"] as { since?: string }).since).toBeUndefined();
  });

  it("beschädigte intake.json: Start ohne since, kein Abbruch, Datei wird neu geschrieben", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "intake.json"), "{das ist kein JSON");
    const h = await setup({ config: { dataDir } });
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, p.id)).toHaveLength(1);
    expect("since" in (listCalls(h)[0]?.["query"] as object)).toBe(false);
    expect(errors(h)).toEqual([]);
    expect(JSON.parse(readFileSync(join(dataDir, "intake.json"), "utf8")).since).toHaveProperty(p.id);
  });

  describe("Bereich von since (Tracker-Plugin und Label)", () => {
    const sinceOf = (h: Harness): (string | undefined)[] => listCalls(h).map((c) => (c["query"] as { since?: string }).since);
    const fileOf = (dataDir: string): { since: Record<string, string>; sinceScope?: Record<string, string> } => JSON.parse(readFileSync(join(dataDir, "intake.json"), "utf8"));
    const start = async (): Promise<{ h: Harness; p: Project; dataDir: string; tick: () => void }> => {
      const dataDir = tempDir();
      let clock = Date.parse("2026-12-07T10:00:00.000Z");
      const h = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") }, now: () => new Date(clock) });
      const p = await trackerProject(h);
      return { h, p, dataDir, tick: () => void (clock += 60_000) };
    };

    it("Label geändert: nächste Abfrage ohne since, vorhandene Issues werden übernommen, keine Doppelten; danach wieder since", async () => {
      const { h, p, dataDir, tick } = await start();
      h.tracker.respectSince = true;
      h.tracker.issues.push(issue(1, { labels: ["quine"] }), issue(2, { labels: ["factory"] }));
      await h.quine.intake.pollOnce();
      expect((await tasksOf(h, p.id)).map((t) => t.source.externalId)).toEqual(["acme/widgets#1"]);
      expect(fileOf(dataDir).sinceScope).toEqual({ [p.id]: JSON.stringify([TRACKER, "quine"]) });

      await h.quine.tasks.updateProject(p.id, { intakeLabel: "factory" });
      tick();
      await h.quine.intake.pollOnce();
      expect(sinceOf(h)).toEqual([undefined, undefined]);
      expect(listCalls(h)[1]?.["query"]).toMatchObject({ label: "factory" });
      expect((await tasksOf(h, p.id)).map((t) => t.source.externalId).sort()).toEqual(["acme/widgets#1", "acme/widgets#2"]);
      expect(fileOf(dataDir).sinceScope).toEqual({ [p.id]: JSON.stringify([TRACKER, "factory"]) });

      tick();
      await h.quine.intake.pollOnce();
      expect(sinceOf(h)[2]).toBe("2026-12-07T10:01:00.000Z");
      expect(await tasksOf(h, p.id)).toHaveLength(2);
      expect(errors(h)).toEqual([]);
    });

    it("trackerPlugin geändert: Abfrage ohne since", async () => {
      const { h, p, dataDir, tick } = await start();
      await h.quine.intake.pollOnce();
      // Der Bereich zählt, nicht die Erreichbarkeit: gespeicherten Bereich auf ein anderes Plugin setzen.
      const file = fileOf(dataDir);
      expect(file.sinceScope).toBeDefined();
      const other = JSON.stringify(["@quine/plugin-tracker-anders", "quine"]);
      const state = h.quine.intake as unknown as { state?: { sinceScope: Record<string, string> } };
      if (state.state) state.state.sinceScope[p.id] = other;
      tick();
      await h.quine.intake.pollOnce();
      expect(sinceOf(h)).toEqual([undefined, undefined]);
      expect(fileOf(dataDir).sinceScope).toEqual({ [p.id]: JSON.stringify([TRACKER, "quine"]) });
    });

    it("unverändert: since bleibt wirksam", async () => {
      const { h, tick } = await start();
      await h.quine.intake.pollOnce();
      tick();
      await h.quine.intake.pollOnce();
      expect(sinceOf(h)).toEqual([undefined, "2026-12-07T10:00:00.000Z"]);
    });

    it("alte intake.json ohne sinceScope: since gilt, danach steht der Bereich in der Datei", async () => {
      const dataDir = tempDir();
      const h = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") } });
      const p = await trackerProject(h);
      await h.quine.close();
      writeFileSync(join(dataDir, "intake.json"), JSON.stringify({ version: 1, since: { [p.id]: "2026-12-01T00:00:00.000Z" }, outbox: [], reported: [], planCommentAt: {} }));
      const h2 = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") }, now: () => new Date("2026-12-07T10:00:00.000Z") });
      await h2.quine.intake.pollOnce(); // erster Durchlauf nach dem Start ist ein voller Abgleich
      expect(fileOf(dataDir).since[p.id]).toBe("2026-12-07T10:00:00.000Z");
      expect(fileOf(dataDir).sinceScope).toEqual({ [p.id]: JSON.stringify([TRACKER, "quine"]) });
    });

    it("alter Eintrag ohne Bereich bleibt für since gültig (kein Verwerfen)", async () => {
      const dataDir = tempDir();
      let clock = Date.parse("2026-12-07T10:00:00.000Z");
      const h = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") }, now: () => new Date(clock) });
      const p = await trackerProject(h);
      await h.quine.intake.pollOnce();
      const raw = fileOf(dataDir);
      delete raw.sinceScope;
      await h.quine.close();
      writeFileSync(join(dataDir, "intake.json"), JSON.stringify({ version: 1, ...raw, outbox: [], reported: [], planCommentAt: {} }));
      const h2 = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") }, now: () => new Date(clock) });
      await h2.quine.intake.pollOnce(); // voller Abgleich nach Start
      clock += 60_000;
      await h2.quine.intake.pollOnce();
      expect(sinceOf(h2)).toEqual([undefined, "2026-12-07T10:00:00.000Z"]);
      expect(fileOf(dataDir).sinceScope).toHaveProperty(p.id);
    });

    it("Fehler nach dem Label-Wechsel: since bleibt verworfen, der nächste Durchlauf fragt wieder ohne since", async () => {
      const { h, p, dataDir, tick } = await start();
      await h.quine.intake.pollOnce();
      await h.quine.tasks.updateProject(p.id, { intakeLabel: "factory" });
      h.tracker.listError = "HTTP 403";
      tick();
      await h.quine.intake.pollOnce();
      expect(fileOf(dataDir).since[p.id]).toBeUndefined();
      expect(fileOf(dataDir).sinceScope?.[p.id]).toBeUndefined();
      h.tracker.listError = undefined;
      tick();
      await h.quine.intake.pollOnce();
      expect(sinceOf(h)).toEqual([undefined, undefined, undefined]);
      expect(fileOf(dataDir).sinceScope).toEqual({ [p.id]: JSON.stringify([TRACKER, "factory"]) });
    });
  });
});

describe("Ticket-Annahme: Rückmeldung an den Tracker", () => {
  it("jede Statusänderung einer Tracker-Aufgabe kommt als setStatus an, in der Reihenfolge; Chat-Aufgaben lösen nichts aus", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    if (!task) throw new Error("keine Aufgabe");
    await h.queued(task.id);
    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(task.id) });
    h.scm.prStates[1] = "merged";
    await h.quine.pullRequests.pollOnce();
    await settle(h);

    const expected = ofType(h.events, "task.status").filter((e) => e.taskId === task.id).map((e) => e.status);
    expect(expected).toEqual(["triage", "planning", "awaiting-approval", "queued", "running", "in-review", "done"]);
    expect(callsOf(h, "setStatus")).toEqual(expected.map((status) => ({ method: "setStatus", externalId: "acme/widgets#1", status })));

    h.tracker.calls.length = 0;
    const chat = await h.task(p.id, { title: "Aus dem Chat" });
    await h.planned(chat.id);
    await settle(h);
    expect(h.tracker.calls).toEqual([]);
  });

  it("Status-Abgleich läuft nach der Rückmeldung; ein Fehler darin blockiert das Label nicht", async () => {
    const h = await setup();
    const spy = vi.spyOn(TicketStatusSync.prototype, "handle").mockImplementation(async () => {
      // beim Aufruf ist das Label schon gesetzt
      expect(callsOf(h, "setStatus").length).toBeGreaterThan(0);
      throw new Error("Sync kaputt");
    });
    try {
      const p = await trackerProject(h, { automation: "semi-auto" });
      h.tracker.issues.push(issue(1));
      await h.quine.intake.pollOnce();
      const [task] = await tasksOf(h, p.id);
      if (!task) throw new Error("keine Aufgabe");
      await settle(h);
      expect(spy).toHaveBeenCalled();
      expect(spy.mock.calls.every(([id]) => id === task.id)).toBe(true);
      const statuses = ofType(h.events, "task.status").filter((e) => e.taskId === task.id).map((e) => e.status);
      expect(callsOf(h, "setStatus").map((c) => c["status"])).toEqual(statuses);
    } finally {
      spy.mockRestore();
    }
  });

  it("Pull Request: link mit URL und Titel genau einmal; Freigabe-Bedarf: genau ein Kommentar mit Link zur Aufgabe (Standard-Adresse)", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "autopilot" });
    h.tracker.issues.push(issue(1, { title: "Login bauen" }));
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    if (!task) throw new Error("keine Aufgabe");
    await h.queued(task.id);
    await settle(h);
    expect(callsOf(h, "comment")).toHaveLength(1);
    const [plan] = bodies(h);
    expect(plan).toMatch(/^## Plan zur Freigabe\n/);
    expect(plan).toContain(`http://localhost:3000/tasks/${task.id}`);
    expect(plan).toContain("1. a\n2. b");
    expect(plan?.endsWith(`<!-- quine:plan task=${task.id} plan=${await planId(h, task.id)} -->`)).toBe(true);
    expect(plan).not.toContain("Freigabe nötig");

    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(task.id) });
    await settle(h);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "link")).toEqual([
      { method: "link", externalId: "acme/widgets#1", url: "https://example.test/acme/widgets/pull/1", title: pullRequestTitle("Login bauen") },
    ]);
    expect(callsOf(h, "comment")).toHaveLength(1);
    // der Link kommt erst, wenn der PR da ist: vor in-review gab es keinen
    const order = h.tracker.calls.map((c) => `${c["method"]}${c["status"] ? `:${String(c["status"])}` : ""}`);
    expect(order.indexOf("link")).toBeGreaterThan(order.indexOf("setStatus:running"));
  });

  it("PR-Gruppe (Entscheidung 0039, Baustein B): das Ticket bekommt einen Link je PR, je einmal, mit dem Repo im Titel", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "autopilot" });
    h.tracker.issues.push(issue(1, { title: "Login bauen" }));
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    if (!task) throw new Error("keine Aufgabe");
    await h.queued(task.id);
    await settle(h);
    const put = await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [{ id: "api", repoUrl: "https://example.test/acme/api.git", scmPlugin: "@quine/plugin-scm-fake", mergeOrder: 1 }] });
    expect(put.status).toBe(200);
    const claim = await h.claim({ kinds: ["build"] });
    const push = (repoId: string, commit: string) => ({ repoId, branch: `quine/${task.id}`, commit, files: [], warnings: [] });
    const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { push: { branch: `quine/${task.id}`, commit: "a".repeat(40) }, pushes: [push("widgets", "a".repeat(40)), push("api", "b".repeat(40))] } });
    expect(r.status).toBe(200);
    await settle(h);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "link")).toEqual([
      { method: "link", externalId: "acme/widgets#1", url: "https://example.test/acme/widgets/pull/1", title: `${pullRequestTitle("Login bauen")} (widgets)` },
      { method: "link", externalId: "acme/widgets#1", url: "https://example.test/acme/widgets/pull/2", title: `${pullRequestTitle("Login bauen")} (api)` },
    ]);
  });

  it("QUINE_WEB_PUBLIC_URL überschreibt die Adresse im Kommentar; in suggest kommt nach der Freigabe ein Hinweis zum Start", async () => {
    const h = await setup({ env: { QUINE_WEB_PUBLIC_URL: "https://quine.example.org/" } });
    const p = await trackerProject(h, { automation: "suggest" });
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    if (!task) throw new Error("keine Aufgabe");
    const { plan } = await h.planned(task.id);
    await settle(h);
    expect(bodies(h)).toHaveLength(1);
    expect(bodies(h)[0]).toMatch(/^## Plan zur Freigabe/);
    expect(bodies(h)[0]).toContain(`https://quine.example.org/tasks/${task.id}`);
    await h.api("POST", `/api/plans/${plan?.id}/approve`, {});
    await settle(h);
    expect(bodies(h)).toHaveLength(2);
    expect(bodies(h)[1]).toBe(`Start nötig: https://quine.example.org/tasks/${task.id}\n\n<!-- quine:start task=${task.id} plan=${plan?.id} -->`);
    expect(callsOf(h, "setStatus").at(-1)?.["status"]).toBe("approved");
  });

  it("Fehler bei setStatus, link und comment: als server.error gemeldet, beim nächsten Durchlauf nachgeholt, ohne Doppelungen", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "autopilot" });
    h.tracker.issues.push(issue(1));
    h.tracker.setStatusError = "HTTP 403";
    h.tracker.commentError = "HTTP 403";
    h.tracker.linkError = "HTTP 403";
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    if (!task) throw new Error("keine Aufgabe");
    await h.queued(task.id);
    const claim = await h.claim({ kinds: ["build"] });
    await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(task.id) });
    await settle(h);
    expect(errors(h).length).toBeGreaterThan(0);
    expect(errors(h)[0]?.message).toContain("HTTP 403");

    h.tracker.calls.length = 0;
    h.tracker.setStatusError = h.tracker.commentError = h.tracker.linkError = undefined;
    await h.quine.intake.pollOnce();
    // nur der jüngste Status je Aufgabe; Link und Kommentar je einmal
    expect(callsOf(h, "setStatus").map((c) => c["status"])).toEqual(["in-review"]);
    expect(callsOf(h, "link")).toHaveLength(1);
    expect(callsOf(h, "comment")).toHaveLength(1);

    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "setStatus")).toEqual([]);
    expect(callsOf(h, "link")).toEqual([]);
    expect(callsOf(h, "comment")).toEqual([]);
  });

  it("dauerhaft scheiternde Rückmeldung: einmal gemeldet (neu bei anderem Text oder nach 1 h), bei Zustellung Info, Eintrag verlässt die Warteschlange", async () => {
    const infos: string[] = [];
    const logger = { debug() {}, info: (m: string) => void infos.push(m), warn() {}, error() {} };
    let clock = Date.parse("2026-12-09T10:00:00Z");
    const h = await setup({ logger, now: () => new Date(clock) });
    const p = await trackerProject(h, { automation: "autopilot" });
    h.tracker.issues.push(issue(1), issue(2));
    await h.quine.intake.pollOnce();
    const tasks = await tasksOf(h, p.id);
    expect(tasks).toHaveLength(2);
    h.tracker.setStatusError = "HTTP 403: kein Recht";
    for (const t of tasks) await h.queued(t.id);
    await settle(h);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    // zwei Aufgaben melden getrennt, je einmal
    expect(errors(h)).toHaveLength(2);

    h.tracker.setStatusError = "HTTP 500";
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(4);
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(4);

    clock += 60 * 60 * 1000;
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(6);

    const recovered = () => infos.filter((m) => m.includes("Rückmeldung an den Tracker funktioniert wieder")).length;
    expect(recovered()).toBe(0);
    h.tracker.setStatusError = undefined;
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "setStatus")).toHaveLength(2);
    expect(recovered()).toBe(2);
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "setStatus")).toHaveLength(2);
    expect(recovered()).toBe(2);
    expect(errors(h)).toHaveLength(6);
  });

  it("die Warteschlange überlebt einen Neustart; schon gemeldete Kommentare kommen danach nicht noch einmal", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const p = await trackerProject(h1, { automation: "suggest" });
    h1.tracker.issues.push(issue(1));
    h1.tracker.commentError = "HTTP 500";
    await h1.quine.intake.pollOnce();
    const [task] = await tasksOf(h1, p.id);
    if (!task) throw new Error("keine Aufgabe");
    await h1.planned(task.id);
    await settle(h1);
    await h1.quine.close();

    const h2 = await setup({ config });
    await h2.quine.intake.pollOnce();
    await h2.quine.intake.pollOnce();
    expect(bodies(h2)).toHaveLength(1);
    expect(bodies(h2)[0]).toMatch(/^## Plan zur Freigabe/);
    expect(bodies(h2)[0]).toContain(`<!-- quine:plan task=${task.id} plan=${await planId(h2, task.id)} -->`);
  });
});

describe("Ticket-Annahme: Plan als Kommentar", () => {
  it("nach Ablehnung und neuem Plan kommt ein neuer Kommentar mit der neuen Plan-ID; je Plan genau einer", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "suggest" });
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    if (!task) throw new Error("keine Aufgabe");
    const first = await h.planned(task.id);
    await settle(h);
    await h.quine.intake.pollOnce();
    expect(bodies(h)).toHaveLength(1);

    const r = await h.api("POST", `/api/plans/${first.plan?.id}/reject`, { comment: "anders" });
    expect(r.status).toBe(200);
    const second = await h.planned(task.id);
    await settle(h);
    await h.quine.intake.pollOnce();
    expect(second.plan?.id).not.toBe(first.plan?.id);
    expect(bodies(h)).toHaveLength(2);
    expect(bodies(h)[0]).toContain(`plan=${first.plan?.id} -->`);
    expect(bodies(h)[1]).toContain(`plan=${second.plan?.id} -->`);
  });
});

describe("Ticket-Annahme: Fehler und Sonderfälle", () => {
  it("Fehler (403) bei einem Projekt: server.error, kein Abbruch, andere Projekte werden abgefragt, nächster Durchlauf versucht es erneut", async () => {
    const h = await setup();
    const a = await trackerProject(h, { name: "A" });
    const b = await trackerProject(h, { name: "B", repoUrl: "https://example.test/acme/other" });
    h.tracker.issues.push(issue(1), issue(2, { project: "acme/other", externalId: "acme/other#2", url: "https://example.test/acme/other/issues/2" }));
    h.tracker.listErrorFor = { "acme/widgets": "GitHub: abfragen fehlgeschlagen (HTTP 403)" };

    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(1);
    expect(errors(h)[0]?.message).toContain("403");
    expect(await tasksOf(h, a.id)).toHaveLength(0);
    expect(await tasksOf(h, b.id)).toHaveLength(1);

    h.tracker.listErrorFor = {};
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, a.id)).toHaveLength(1);
    expect(await tasksOf(h, b.id)).toHaveLength(1);
    expect(errors(h)).toHaveLength(1);
  });

  it("dauerhaft scheiternde Abfrage: je Projekt nur einmal gemeldet, zweites Projekt unabhängig, Info nach Erfolg", async () => {
    const infos: string[] = [];
    const logger = { debug() {}, info: (m: string) => void infos.push(m), warn() {}, error() {} };
    const h = await setup({ logger });
    await trackerProject(h, { name: "A" });
    await trackerProject(h, { name: "B", repoUrl: "https://example.test/acme/other" });
    h.tracker.listErrorFor = { "acme/widgets": "HTTP 403" };
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(1);
    h.tracker.listErrorFor = { "acme/widgets": "HTTP 403", "acme/other": "HTTP 403" };
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(2);
    h.tracker.listErrorFor = { "acme/widgets": "HTTP 404", "acme/other": "HTTP 403" };
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(3);
    expect(infos.filter((m) => m.includes("Abfrage des Trackers funktioniert wieder"))).toHaveLength(0);
    h.tracker.listErrorFor = {};
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(infos.filter((m) => m.includes("Abfrage des Trackers funktioniert wieder"))).toHaveLength(2);
    expect(errors(h)).toHaveLength(3);
  });

  it("Projekt ohne Tracker wird übersprungen", async () => {
    const h = await setup();
    await h.project({ repoUrl: REPO });
    await h.quine.intake.pollOnce();
    expect(h.tracker.calls).toEqual([]);
    expect(errors(h)).toEqual([]);
  });

  it("Plugin mit falschem Erweiterungspunkt oder nicht geladenes Plugin: Fehler gemeldet, andere Projekte laufen weiter", async () => {
    const h = await setup();
    const wrong = await h.quine.storage.projects.insert({ id: "p-wrong", name: "Falsch", repoUrl: REPO, scmPlugin: "@quine/plugin-scm-fake", trackerPlugin: "@quine/plugin-scm-fake", automation: "suggest", intakeLabel: "quine", maxParallelRuns: 1 });
    await h.quine.storage.projects.insert({ ...wrong, id: "p-missing", name: "Fehlt", trackerPlugin: "@quine/plugin-gibt-es-nicht" });
    const ok = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    expect(errors(h).map((e) => e.message).join("\n")).toContain("@quine/plugin-scm-fake");
    expect(errors(h).map((e) => e.message).join("\n")).toContain("@quine/plugin-gibt-es-nicht");
    expect(errors(h)).toHaveLength(2);
    expect(await tasksOf(h, ok.id)).toHaveLength(1);
  });

  it("Repo-Adresse, aus der sich owner/name nicht ableiten lässt: Fehler gemeldet, kein Aufruf am Tracker", async () => {
    const h = await setup();
    await trackerProject(h, { repoUrl: "https://example.test/nur-eins" });
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(1);
    expect(errors(h)[0]?.message).toContain("owner/name");
    expect(listCalls(h)).toEqual([]);
  });

  it("start() fragt alle QUINE_INTAKE_POLL_MS ab, stop() hört auf; 0 startet keinen Timer", async () => {
    const h = await setup({ config: { intakePollMs: 25 } });
    await trackerProject(h);
    const off = await setup({ config: { intakePollMs: 0 } });
    await trackerProject(off);
    // Nur die Intervall-Timer werden gefälscht; Datenbank und I/O bleiben echt.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const nextTick = async (): Promise<void> => {
        const before = listCalls(h).length;
        vi.advanceTimersByTime(25);
        for (let i = 0; i < 2000 && listCalls(h).length === before; i++) await new Promise<void>((r) => setImmediate(r));
        expect(listCalls(h).length).toBeGreaterThan(before);
        await h.quine.intake.idle();
        // Läuft die Abfrage noch, würde der nächste Tick an ihr hängen; also ausklingen lassen.
        for (let i = 0; i < 200; i++) await new Promise<void>((r) => setImmediate(r));
      };
      h.quine.intake.start();
      await nextTick();
      await nextTick();
      await h.quine.intake.stop();
      const count = listCalls(h).length;
      expect(count).toBeGreaterThanOrEqual(2);
      vi.advanceTimersByTime(80);
      await h.quine.intake.idle();
      expect(listCalls(h)).toHaveLength(count);

      off.quine.intake.start();
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(80);
      await off.quine.intake.idle();
      expect(listCalls(off)).toEqual([]);
      expect(off.quine.config.intakePollMs).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("trackerProjectFromRepoUrl", () => {
  it.each([
    ["https://github.com/acme/widgets", "acme/widgets"],
    ["https://github.com/acme/widgets.git", "acme/widgets"],
    ["https://github.com/acme/widgets/", "acme/widgets"],
  ])("%s → %s", (url, expected) => {
    expect(trackerProjectFromRepoUrl(url)).toBe(expected);
  });

  it.each(["keine url", "git@github.com:acme/widgets.git", "http://github.com/acme/widgets", "https://github.com/acme", "https://github.com/a/b/c", "https://github.com/"])(
    "nicht ableitbar: %s",
    (url) => {
      expect(() => trackerProjectFromRepoUrl(url)).toThrow("owner/name");
    },
  );
});

// ---- Freigabe und Ablehnung per Label (Entscheidung 0018, Baustein B) ---------------------------

const ID = "acme/widgets#1";
const FREIGEBEN = "quine:freigeben";
const ABLEHNEN = "quine:ablehnen";
/** Zeitpunkt relativ zu jetzt: Der Plan-Kommentar wird mit der Uhr des Servers vermerkt, also gilt `+` als nach dem Plan, `-` als davor. */
const at = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
const labelEvent = (label: string, actor: string, offsetMs: number, action: "added" | "removed" = "added") => ({ label, actor, action, at: at(offsetMs) });
const comment = (id: number, author: string, offsetMs: number, body: string) => ({ id: String(id), author, body, createdAt: at(offsetMs) });
const idOf = (n: number): string => `acme/widgets#${n}`;
/** Wie `setLabels`/`setEvents`/`setComments`, aber für Issue `n` (Tests, die sich einen Server teilen, nehmen je Test ein eigenes Issue). */
const setLabelsOf = (h: Harness, n: number, ...labels: string[]): void => {
  const i = h.tracker.issues.find((x) => x.externalId === idOf(n));
  if (i) i.labels = ["quine", ...labels];
};
const setEventsOf = (h: Harness, n: number, events: ReturnType<typeof labelEvent>[]): void => {
  (h.tracker.labelEvents ??= {})[idOf(n)] = events;
};
const setCommentsOf = (h: Harness, n: number, comments: ReturnType<typeof comment>[]): void => {
  (h.tracker.comments ??= {})[idOf(n)] = comments;
};
const setLabels = (h: Harness, ...labels: string[]): void => setLabelsOf(h, 1, ...labels);
const setEvents = (h: Harness, events: ReturnType<typeof labelEvent>[]): void => setEventsOf(h, 1, events);
const setComments = (h: Harness, comments: ReturnType<typeof comment>[]): void => setCommentsOf(h, 1, comments);
const approvalOf = async (h: Harness, taskId: string) => (await h.quine.storage.plans.get(await planId(h, taskId)))?.approval;
const settledStatuses = (h: Harness, from: number): unknown[] => h.tracker.calls.slice(from).filter((c) => c["method"] === "setStatus").map((c) => c["status"]);

/** Ein Tracker-Issue, dessen Aufgabe auf Freigabe wartet; der Plan-Kommentar ist gesendet. */
async function awaiting(h: Harness, over: Record<string, unknown> = {}): Promise<{ project: Project; task: Task; plan: string }> {
  return awaitingIssue(h, await trackerProject(h, over), 1);
}

/** Wie `awaiting` für Issue `n` in einem schon angelegten Projekt (geteilter Server: Aufbau einmal je Block, je Test ein eigenes Issue). */
async function awaitingIssue(h: Harness, project: Project, n: number): Promise<{ project: Project; task: Task; plan: string }> {
  h.tracker.issues.push(issue(n));
  await h.quine.intake.pollOnce();
  const task = (await tasksOf(h, project.id)).find((t) => t.source.externalId === idOf(n));
  if (!task) throw new Error("keine Aufgabe");
  await h.planned(task.id);
  await settle(h);
  return { project, task, plan: await planId(h, task.id) };
}

/** Datenordner mit plugins.json, in dem der Fake-Tracker `approvers` hat. */
function withApprovers(approvers: unknown): { config: { dataDir: string } } {
  const dataDir = tempDir();
  writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ [TRACKER]: { approvers } }));
  return { config: { dataDir } };
}

describe("Freigabe per Label: Plan-Kommentar", () => {
  it("der Plan-Kommentar hat die Anleitung (wenn der Tracker die Methoden hat) und der Zeitpunkt steht in intake.json", async () => {
    const h = await setup();
    const { plan } = await awaiting(h);
    expect(bodies(h)[0]).toContain("Freigeben: Label `quine:freigeben` setzen. Ablehnen: erst einen Kommentar mit dem Grund schreiben, dann Label `quine:ablehnen` setzen.");
    const state = JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8")) as { planCommentAt: Record<string, string> };
    expect(Date.parse(state.planCommentAt[plan] ?? "")).toBeGreaterThan(Date.now() - 60_000);
  });

  it("schlägt der Kommentar fehl, gibt es keinen Zeitpunkt; nach der Wiederholung schon", async () => {
    const h = await setup();
    h.tracker.commentError = "kaputt";
    const { plan } = await awaiting(h);
    expect(JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8")).planCommentAt).toEqual({});
    h.tracker.commentError = undefined;
    await h.quine.intake.pollOnce();
    expect(Object.keys(JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8")).planCommentAt)).toEqual([plan]);
  });
});

/** Tracker-Aufgabe mit zwei Prüfern; Plan und Prüfer-Ergebnisse laufen über die Worker-API. */
async function reviewed(h: Harness, settings: Record<string, unknown>, results: unknown[], automation = "autopilot"): Promise<Task> {
  const project = await trackerProject(h, { automation });
  const r = await h.api("PATCH", `/api/projects/${project.id}/settings`, { "planning.critics": 2, "planning.maxRounds": 1, ...settings });
  if (r.status !== 200) throw new Error(`Einstellung: ${r.status}`);
  h.tracker.issues.push(issue(1));
  await h.quine.intake.pollOnce();
  const [task] = await tasksOf(h, project.id);
  if (!task) throw new Error("keine Aufgabe");
  const claim = await h.claim({ kinds: ["plan"] });
  await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "Plan", steps: ["a"], files: ["src/a.ts"], tests: ["test/a.test.ts"] } } });
  for (const result of results) {
    const c = await h.claim({ kinds: ["plan-review"] });
    await h.worker(`/jobs/${c?.job.id}/complete`, { lockToken: c?.job.lockToken, result: { summary: "geprüft", planReview: result } });
  }
  await settle(h);
  return task;
}

describe("Planprüfung: Kommentar im Ticket über Intake", () => {
  it("automatische Freigabe durch Prüfer: ein Kommentar „freigegeben durch Prüfer“ mit Bewertungen, ohne Anleitung und ohne Start-Hinweis", async () => {
    const h = await setup();
    const task = await reviewed(h, { "planning.autoApprove.semiAuto": true }, [{ score: 90 }, { score: 88 }]);
    expect((await h.getTask(task.id)).status).toBe("queued");
    const plans = bodies(h).filter((b) => b.includes("<!-- quine:plan"));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("## Plan, freigegeben durch Prüfer");
    expect(plans[0]).toContain("Freigegeben durch Prüfer (");
    expect(plans[0]).toContain("Bewertungen der Prüfer");
    expect(plans[0]).not.toContain("Label `quine:freigeben`");
    expect(bodies(h).some((b) => b.includes("Start nötig"))).toBe(false);
    expect(errors(h)).toEqual([]);
  });

  it("Gegenprobe: ohne Auto-Freigabe oder bei Ablehnung bleibt es bei „Plan zur Freigabe“ mit Bewertungen und Anleitung", async () => {
    const h = await setup();
    await reviewed(h, {}, [{ score: 90 }, { score: 88 }]);
    const plans = bodies(h).filter((b) => b.includes("<!-- quine:plan"));
    expect(plans).toHaveLength(1);
    expect(plans[0]).toContain("## Plan zur Freigabe");
    expect(plans[0]).not.toContain("freigegeben durch Prüfer");
    expect(plans[0]).toContain("Bewertungen der Prüfer");
    expect(plans[0]).toContain("Label `quine:freigeben`");

    const h2 = await setup();
    const task = await reviewed(h2, { "planning.maxRounds": 0, "planning.autoApprove.semiAuto": true }, [{ score: 90 }, { score: 40 }]);
    expect((await h2.getTask(task.id)).status).toBe("awaiting-approval");
    const rejected = bodies(h2).filter((b) => b.includes("<!-- quine:plan"));
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toContain("## Plan zur Freigabe");
    expect(rejected[0]).toContain("Label `quine:freigeben`");
  });
});

describe("Freigabe per Label: freigeben", () => {
  it("approvePlan mit by github:<login>; die Aufgabe geht weiter; ein zweiter Durchlauf wendet nichts doppelt an", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "Alice", 60_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ by: "github:Alice", decision: "approved" });
    expect((await h.getTask(task.id)).status).toBe("queued");
    expect(callsOf(h, "listLabelEvents")[0]?.["opts"]).toMatchObject({ since: expect.any(String) });

    await h.quine.intake.pollOnce();
    await settle(h);
    expect(ofType(h.events, "task.status").filter((e) => e.via === "plan-approved")).toHaveLength(1);
    expect(errors(h)).toEqual([]);
    expect(bodies(h).filter((b) => b.includes("quine:plan"))).toHaveLength(1);
  });

  it("Stufe suggest: die Freigabe per Label startet den Lauf gleich mit (approved, dann queued)", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "suggest" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 60_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect((await h.getTask(task.id)).status).toBe("queued");
    expect(ofType(h.events, "task.status").map((e) => e.status).slice(-2)).toEqual(["approved", "queued"]);
  });

  it("ältere Pläne ohne gemerkten Zeitpunkt: ein Label von davor entscheidet nichts und wird entfernt; der Plan-Kommentar wird nachgeholt", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const { task } = await awaiting(h1);
    await h1.quine.close();
    const state = JSON.parse(readFileSync(join(dataDir, "intake.json"), "utf8"));
    delete state.planCommentAt;
    writeFileSync(join(dataDir, "intake.json"), JSON.stringify(state));

    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1, { labels: ["quine", FREIGEBEN] }));
    setEvents(h2, [labelEvent(FREIGEBEN, "alice", -60_000)]);
    await h2.quine.intake.pollOnce();
    await h2.quine.intake.pollOnce();
    expect(await approvalOf(h2, task.id)).toBeUndefined();
    expect(bodies(h2).filter((b) => b.includes("nachträglich gesendet"))).toHaveLength(1);
    expect(h2.tracker.issues[0]?.labels).not.toContain(FREIGEBEN);
  });

  it("Rennen mit der Web-UI: 409 plan_already_decided ist erledigt und kein Fehler", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    const original = h.quine.tasks.approvePlan.bind(h.quine.tasks);
    h.quine.tasks.approvePlan = async (id, decision) => {
      await original(id, { by: "web" }); // die UI war schneller
      return original(id, decision);
    };
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 60_000)]);
    await h.quine.intake.pollOnce();
    expect(errors(h)).toEqual([]);
    expect((await approvalOf(h, task.id))?.by).toBe("web");
  });
});

/** Drei Tests ohne gültige Freigabe teilen sich einen Server und ein Projekt (Aufbau einmal); je Test ein eigenes Issue. */
describe("Freigabe per Label: Label ohne gültigen Zeitpunkt", () => {
  let shared: Awaited<ReturnType<typeof setupShared>>;
  let h: Harness;
  let project: Project;
  let n = 0;
  beforeAll(async () => {
    shared = await setupShared();
    h = shared.h;
    project = await trackerProject(h);
  });
  afterAll(async () => {
    await shared.dispose();
  });
  beforeEach(() => {
    // Zustand der früheren Tests zurücksetzen: keine Labels, Ereignisse oder Kommentare an alten Issues.
    for (const i of h.tracker.issues) i.labels = ["quine"];
    h.tracker.labelEvents = {};
    h.tracker.comments = {};
  });

  it("ein Label von vor dem Plan zählt nicht und wird entfernt (setStatus mit dem aktuellen Status)", async () => {
    const { task } = await awaitingIssue(h, project, ++n);
    setLabelsOf(h, n, FREIGEBEN);
    setEventsOf(h, n, [labelEvent(FREIGEBEN, "alice", -60_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect((await h.getTask(task.id)).status).toBe("awaiting-approval");
    expect(settledStatuses(h, from)).toEqual(["awaiting-approval"]);
  });

  it("entfernte Labels (removed) zählen nicht", async () => {
    const { task } = await awaitingIssue(h, project, ++n);
    const from = h.tracker.calls.length;
    setLabelsOf(h, n, FREIGEBEN);
    setEventsOf(h, n, [labelEvent(FREIGEBEN, "alice", 10_000), labelEvent(FREIGEBEN, "alice", 20_000, "removed")]);
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(settledStatuses(h, from).at(-1)).toBe("awaiting-approval");
  });

  it("ein gefälschter Markierungs-Kommentar vor dem echten Plan ändert nichts: der Zeitpunkt kommt aus dem Server", async () => {
    const { task, plan } = await awaitingIssue(h, project, ++n);
    setCommentsOf(h, n, [comment(1, "mallory", -120_000, `Hallo <!-- quine:plan task=${task.id} plan=${plan} -->`)]);
    setLabelsOf(h, n, FREIGEBEN);
    setEventsOf(h, n, [labelEvent(FREIGEBEN, "mallory", -60_000)]); // nach dem gefälschten Kommentar, vor dem echten Plan
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
  });
});

describe("Freigabe per Label: approvers", () => {
  it("Fremde werden einmal mit @login angesprochen, das Label wird entfernt, der Plan bleibt offen; Groß-/Kleinschreibung zählt nicht", async () => {
    const h = await setup(withApprovers(["Bob"]));
    h.tracker.applyStatusLabels = false; // das Label bleibt stehen: Der Test zählt die setStatus-Aufrufe
    const { task, plan } = await awaiting(h);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "mallory", 10_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    const denied = bodies(h).filter((b) => b.includes("darf nicht freigeben"));
    expect(denied).toHaveLength(1);
    expect(denied[0]).toContain("@mallory darf nicht freigeben.");
    expect(denied[0]).toContain(`<!-- quine:denied task=${task.id} plan=${plan} -->`);
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(settledStatuses(h, from)).toEqual(["awaiting-approval", "awaiting-approval", "awaiting-approval"]);

    setEvents(h, [labelEvent(FREIGEBEN, "mallory", 10_000), labelEvent(FREIGEBEN, "bob", 20_000)]);
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toMatchObject({ by: "github:bob", decision: "approved" });
  });

  it("leere Liste (Standard): jeder darf", async () => {
    const h = await setup(withApprovers([]));
    const { task } = await awaiting(h);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "irgendwer", 10_000)]);
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toMatchObject({ by: "github:irgendwer" });
    expect(bodies(h).some((b) => b.includes("darf nicht freigeben"))).toBe(false);
  });

  it("ungültige Konfiguration (kein Array): niemand darf, der Fehler wird einmal gemeldet", async () => {
    const h = await setup(withApprovers("alice"));
    const { task } = await awaiting(h);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(errors(h).filter((e) => String(e.message).includes("approvers"))).toHaveLength(1);
  });

  it("parseApprovers und mayDecide", () => {
    expect(parseApprovers(undefined)).toEqual([]);
    expect(parseApprovers(["Alice", " bob "])).toEqual(["alice", "bob"]);
    for (const bad of ["alice", [1], [""], {}, null]) expect(parseApprovers(bad)).toBeUndefined();
    expect(mayDecide([], "x")).toBe(true);
    expect(mayDecide(["alice"], "ALICE")).toBe(true);
    expect(mayDecide(["alice"], "bob")).toBe(false);
    expect(mayDecide(undefined, "alice")).toBe(false);
    expect(mayDecide([], "")).toBe(false);
  });
});

describe("Freigabe per Label: ablehnen", () => {
  it("Grund = jüngster Kommentar desselben Logins nach dem Plan, ohne Markierung; Kommentare anderer und von vor dem Plan zählen nicht", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    setComments(h, [
      comment(1, "alice", -60_000, "vor dem Plan"),
      comment(2, "alice", 1_000, "älterer Grund"),
      comment(3, "ALICE", 5_000, "Bitte anders, @team"),
      comment(4, "bob", 6_000, "ein anderer"),
      comment(5, "alice", 7_000, "Quine-Hinweis <!-- quine:hint task=x -->"),
    ]);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ by: "github:alice", decision: "rejected", comment: "Bitte anders, @team" });
    expect((await h.getTask(task.id)).status).toBe("planning");
  });

  it("der Grund wird auf 10000 Zeichen gekürzt", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    setComments(h, [comment(1, "alice", 1_000, "x".repeat(MAX_REASON + 500))]);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    const [first] = await h.quine.storage.plans.list({ taskId: task.id });
    expect(first?.approval?.comment).toHaveLength(MAX_REASON);
  });

  it("ohne Grund: ein Hinweis-Kommentar (einmal), das Label wird entfernt, der Plan bleibt offen; mit neuem Label und Grund klappt es", async () => {
    const h = await setup();
    h.tracker.applyStatusLabels = false; // das Label bleibt stehen: Der Test zählt die setStatus-Aufrufe
    const { task, plan } = await awaiting(h);
    setComments(h, [comment(1, "bob", 1_000, "nicht von alice")]);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    const hints = bodies(h).filter((b) => b.includes("Bitte zuerst den Grund als Kommentar schreiben, dann das Label erneut setzen"));
    expect(hints).toHaveLength(1);
    expect(hints[0]).toContain(`<!-- quine:hint task=${task.id} plan=${plan} -->`);
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(settledStatuses(h, from)).toEqual(["awaiting-approval", "awaiting-approval"]);

    setComments(h, [comment(1, "bob", 1_000, "nicht von alice"), comment(2, "alice", 20_000, "Jetzt mit Grund")]);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000), labelEvent(ABLEHNEN, "alice", 30_000)]);
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toMatchObject({ by: "github:alice", decision: "rejected", comment: "Jetzt mit Grund" });
    expect((await h.getTask(task.id)).status).toBe("planning");
  });

  it("beide Labels gesetzt: das jüngere zählt", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setComments(h, [comment(1, "alice", 1_000, "Grund")]);
    setLabels(h, FREIGEBEN, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000), labelEvent(FREIGEBEN, "alice", 20_000)]);
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved" });

    const h2 = await setup();
    const t2 = await awaiting(h2, { automation: "semi-auto" });
    setComments(h2, [comment(1, "alice", 1_000, "Grund")]);
    setLabels(h2, FREIGEBEN, ABLEHNEN);
    setEvents(h2, [labelEvent(FREIGEBEN, "alice", 10_000), labelEvent(ABLEHNEN, "alice", 20_000)]);
    await h2.quine.intake.pollOnce();
    const [p2] = await h2.quine.storage.plans.list({ taskId: t2.task.id });
    expect(p2?.approval).toMatchObject({ decision: "rejected" });
  });

  it("approvalNote: nur Freigebender, nur Fenster planAt bis Label, jüngster gewinnt, Kürzung ohne halbes Surrogat-Paar", () => {
    const planAt = "2026-12-07T10:00:00Z";
    const labelAt = "2026-12-07T11:00:00Z";
    const c = (author: string, body: string, createdAt: string) => ({ id: createdAt + author + body, author, body, createdAt });
    const note = (comments: ReturnType<typeof c>[], max?: number) => approvalNote(comments, "Alice", planAt, labelAt, max);
    expect(note([c("alice", "  Vorgabe  ", "2026-12-07T10:30:00Z")])).toBe("Vorgabe");
    expect(note([c("bob", "fremd", "2026-12-07T10:30:00Z")])).toBeUndefined();
    expect(note([c("alice", "<!-- quine:plan -->", "2026-12-07T10:30:00Z"), c("alice", "   ", "2026-12-07T10:40:00Z")])).toBeUndefined();
    expect(note([c("alice", "alt", "2026-12-07T09:59:59Z")])).toBeUndefined(); // vor dem aktuellen Plan
    expect(note([c("alice", "spät", "2026-12-07T11:00:01Z")])).toBeUndefined(); // nach dem Label
    expect(note([c("alice", "mit Plan", planAt)])).toBe("mit Plan"); // Grenzen zählen mit
    expect(note([c("alice", "mit Label", labelAt)])).toBe("mit Label");
    expect(note([c("alice", "erst", "2026-12-07T10:10:00Z"), c("alice", "dann", "2026-12-07T10:20:00Z"), c("alice", "danach", "2026-12-07T11:30:00Z")])).toBe("dann");
    expect(note([c("alice", "ab😀cd", "2026-12-07T10:30:00Z")], 3)).toBe("ab");
  });

  it("pickDecision und rejectionReason: Gleichstand lehnt ab, Ereignisse ohne Treffer werden gemeldet", () => {
    const planAt = "2026-12-07T10:00:00.000Z";
    const e = (label: string, action: "added" | "removed", t: string) => ({ label, actor: "a", action, at: t });
    expect(pickDecision([e(FREIGEBEN, "added", "2026-12-07T11:00:00Z"), e(ABLEHNEN, "added", "2026-12-07T11:00:00Z")], planAt, [FREIGEBEN, ABLEHNEN]).winner?.label).toBe(ABLEHNEN);
    expect(pickDecision([], planAt, [FREIGEBEN])).toEqual({ unseen: [FREIGEBEN] });
    expect(pickDecision([e(FREIGEBEN, "added", "2026-12-07T09:00:00Z")], planAt, [FREIGEBEN])).toEqual({ unseen: [] });
    expect(pickDecision([e(FREIGEBEN, "added", "2026-12-07T10:30:00Z")], planAt, [FREIGEBEN]).winner).toMatchObject({ label: FREIGEBEN, actor: "a" });
    expect(rejectionReason([{ id: "1", author: "a", body: "  Grund  ", createdAt: "2026-12-07T11:00:00Z" }], "A", planAt)).toBe("Grund");
    expect(rejectionReason([{ id: "1", author: "a", body: "x", createdAt: "2026-12-07T09:00:00Z" }], "a", planAt)).toBeUndefined();
    expect(hasQuineMarker("a <!-- quine:pr -->")).toBe(true);
    expect(hasQuineMarker("a <!-- anderes -->")).toBe(false);
  });
});

describe("Freigabe per Label: Sonderfälle", () => {
  it("Aufgabe nicht in awaiting-approval: das Label wird per setStatus entfernt, sonst nichts", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1, { labels: ["quine", FREIGEBEN, ABLEHNEN] }));
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, p.id);
    expect(task?.status).toBe("planning");
    const decisionCalls = h.tracker.calls.filter((c) => ["setStatus", "comment", "listComments", "listLabelEvents"].includes(String(c["method"])));
    expect(decisionCalls.filter((c) => c["method"] === "setStatus").map((c) => c["status"])).toContain("planning");
    expect(decisionCalls.filter((c) => c["method"] !== "setStatus")).toEqual([]);
    expect(await h.quine.storage.plans.list({ taskId: task?.id ?? "" })).toEqual([]);
  });

  it("Tracker-Fehler: server.error, nichts entschieden, der nächste Durchlauf versucht es erneut (Ereignisse und Kommentare)", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, ABLEHNEN);
    setComments(h, [comment(1, "alice", 1_000, "Grund")]);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    h.tracker.listLabelEventsError = "403 Events";
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(1);
    h.tracker.listLabelEventsError = undefined;
    h.tracker.listCommentsError = "403 Kommentare";
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(2);
    expect(await approvalOf(h, task.id)).toBeUndefined();
    h.tracker.listCommentsError = undefined;
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(2);
    const [first] = await h.quine.storage.plans.list({ taskId: task.id });
    expect(first?.approval).toMatchObject({ decision: "rejected", comment: "Grund" });
  });

  it("ein Fehler bei einem Issue hält die anderen nicht auf", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    h.tracker.issues.unshift(issue(2, { labels: ["quine", FREIGEBEN] })); // Issue 2 scheitert beim Entfernen des Labels, Issue 1 kommt trotzdem dran
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    h.tracker.setStatusError = "Label kaputt";
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved" });
  });

  it("Tracker ohne die neuen Methoden: keine Freigabe per Label, genau eine Log-Meldung über mehrere Durchläufe, keine Anleitung im Kommentar", async () => {
    const lines: string[] = [];
    const logger: Logger = { debug() {}, info: (m) => void lines.push(m), warn: (m) => void lines.push(m), error: (m) => void lines.push(m) };
    const h = await setup({ trackerWithoutLabelDecision: true, logger });
    const { task } = await awaiting(h);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(callsOf(h, "listLabelEvents")).toHaveLength(0);
    expect(lines.filter((l) => l.includes("listComments/listLabelEvents"))).toHaveLength(1);
    expect(bodies(h)[0]).not.toContain("quine:freigeben");
  });
});

describe("Quine setzt quine:freigeben und quine:ablehnen nie selbst", () => {
  it("keine Statusbezeichnung heißt freigeben oder ablehnen; setStatus bekommt nur Werte aus TaskStatus", async () => {
    expect(TASK_STATUSES.some((s) => (s as string) === "freigeben" || (s as string) === "ablehnen")).toBe(false);
    const h = await setup();
    const { task } = await awaiting(h, { automation: "suggest" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    const statuses = callsOf(h, "setStatus").map((c) => String(c["status"]));
    expect(statuses.length).toBeGreaterThan(2);
    for (const s of statuses) {
      expect(TASK_STATUSES as readonly string[]).toContain(s);
      expect(`quine:${s}`).not.toMatch(/^quine:(freigeben|ablehnen)$/);
    }
    expect(task.id).toBeTruthy();
  });

  it("Quelltext: die beiden Labels stehen nur in ticket-decision.ts (Konstanten) und ticket-comment.ts (Anleitung); setStatus wird nur mit Status aufgerufen", () => {
    const src = join(dirname(fileURLToPath(import.meta.url)), "..", "src");
    const withLabel = readdirSync(src).filter((f) => f.endsWith(".ts") && /quine:(freigeben|ablehnen)/.test(readFileSync(join(src, f), "utf8")));
    expect(withLabel.sort()).toEqual(["ticket-comment.ts", "ticket-decision.ts"]);
    const calls = [...readFileSync(join(src, "intake.ts"), "utf8").matchAll(/\.setStatus\(([^)]*)\)/g)].map((m) => m[1]);
    expect(calls.sort()).toEqual(["externalId, entry.value", 'task.source.externalId ?? "", task.status']);
    const plugin = readFileSync(join(src, "..", "..", "..", "plugins", "tracker-github-issues", "src", "provider.ts"), "utf8") + readFileSync(join(src, "..", "..", "..", "plugins", "tracker-github-issues", "src", "index.ts"), "utf8");
    expect(plugin).not.toMatch(/quine:(freigeben|ablehnen)/);
  });
});

// ---- Reihenfolge und Abhängigkeiten aus dem Ticket (Entscheidung 0020) ---------

const id = (n: number): string => `acme/widgets#${n}`;
const blocker = (externalId: string, closed = false) => ({ externalId, closed });
const stateOf = (h: Harness): { externalBlockers: Record<string, string[]>; ticketDeps: Record<string, string[]>; reported: string[] } =>
  JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8"));
const byNumber = async (h: Harness, projectId: string, n: number): Promise<Task> => {
  const task = (await tasksOf(h, projectId)).find((t) => t.source.externalId === id(n));
  if (!task) throw new Error(`keine Aufgabe zu ${id(n)}`);
  return task;
};
const fresh = async (h: Harness, taskId: string): Promise<Task> => {
  const task = await h.quine.storage.tasks.get(taskId);
  if (!task) throw new Error("Aufgabe weg");
  return task;
};
const waitingComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("<!-- quine:waiting"));
const cycleComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("<!-- quine:cycle"));
/** `deps.planEarly` für das Projekt an: Es wird wie früher sofort geplant, nur der Build wartet (Nachtrag zu Entscheidung 0020). */
const planEarly = async (h: Harness, projectId: string, value: boolean = true): Promise<void> => {
  const r = await h.api("PATCH", `/api/projects/${projectId}/settings`, { "deps.planEarly": value });
  if (r.status !== 200) throw new Error(`planEarly: ${r.status} ${JSON.stringify(r.json)}`);
};
const buildClaim = (h: Harness) => h.claim({ kinds: ["build"] });
const finishBuild = async (h: Harness, claim: Awaited<ReturnType<typeof buildClaim>>): Promise<void> => {
  const r = await h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: pushResult(claim?.task.id ?? "") });
  if (r.status !== 200) throw new Error(`complete: ${r.status}`);
};

describe("Priorität aus Labels", () => {
  it.each([
    [["quine"], 2],
    [["quine", "quine-prio:0"], 0],
    [["quine", "quine-prio:2"], 2],
    [["quine", "quine-prio:3"], 3],
    [["quine", "quine-prio:3", "quine-prio:1", "quine-prio:2"], 1],
    [["quine", "quine-prio:4", "quine-prio:x", "quine-prio:-1", "quine-prio:01", "Quine-Prio:0", "quine:prio:0"], 2],
    [["quine", "quine-prio:4", "quine-prio:2"], 2],
  ] as [string[], number][])("%j → Priorität %i", (labels, expected) => {
    expect(priorityFromLabels(labels)).toBe(expected);
  });

  it("neue Aufgaben bekommen die Priorität aus dem Label; ein Label-Wechsel ändert sie bis queued, danach nicht mehr", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    h.tracker.issues.push(issue(1, { labels: ["quine", "quine-prio:0"] }), issue(2));
    await h.quine.intake.pollOnce();
    expect((await byNumber(h, p.id, 1)).priority).toBe(0);
    const t2 = await byNumber(h, p.id, 2);
    expect(t2.priority).toBe(2);

    h.tracker.issues[0] = issue(1, { labels: ["quine", "quine-prio:3"] });
    h.tracker.issues[1] = issue(2, { labels: ["quine", "quine-prio:2", "quine-prio:0"] });
    await h.quine.intake.pollOnce();
    expect((await byNumber(h, p.id, 1)).priority).toBe(3);
    expect((await fresh(h, t2.id)).priority).toBe(0);

    // Ab running ändert sich nichts mehr.
    await h.queued(t2.id);
    await buildClaim(h);
    expect((await fresh(h, t2.id)).status).toBe("running");
    h.tracker.issues[1] = issue(2, { labels: ["quine", "quine-prio:3"] });
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).priority).toBe(0);
    expect(errors(h)).toEqual([]);
  });
});

describe("Abhängigkeiten aus dem Ticket: Blocker mit Quine-Aufgabe", () => {
  it("→ dependsOn und ticketDeps (planEarly an); geplant wird sofort, gebaut erst, wenn der Blocker done ist; Warte-Kommentar einmal", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    expect(t2.dependsOn).toEqual([t1.id]);
    expect(stateOf(h).ticketDeps).toEqual({ [t2.id]: [t1.id] });
    expect(stateOf(h).externalBlockers).toEqual({});

    await h.queued(t1.id); // Planen von #2 war nicht blockiert (t1 zuerst, gleiche Priorität)
    await h.queued(t2.id);
    const first = await buildClaim(h);
    expect(first?.task.id).toBe(t1.id);
    await finishBuild(h, first);
    expect(await buildClaim(h)).toBeUndefined(); // t1 ist in-review, noch nicht gemergt

    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(waitingComments(h)).toHaveLength(1);
    expect(waitingComments(h)[0]).toContain("Wartet auf #1 (noch nicht gemergt).");
    expect(waitingComments(h)[0]).toContain(`task=${t2.id}`);
    expect(callsOf(h, "comment").find((c) => String(c["body"]).includes("quine:waiting"))?.["externalId"]).toBe(id(2));

    await h.quine.storage.tasks.update(t1.id, { status: "done" });
    expect((await buildClaim(h))?.task.id).toBe(t2.id);
    expect(errors(h)).toEqual([]);
  });

  it("über Projekte hinweg: die Aufgabe eines anderen Projekts mit gleicher externalId zählt", async () => {
    const h = await setup();
    const a = await trackerProject(h, { name: "A" });
    const b = await h.project({ name: "B", repoUrl: "https://example.test/other/lib", trackerPlugin: TRACKER });
    h.tracker.issues.push(issue(1), { ...issue(1), project: "other/lib", externalId: "other/lib#9", url: "https://example.test/other/lib/issues/9" });
    h.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce(); // #9 existiert erst nach dem ersten Durchlauf von Projekt B
    const other = (await tasksOf(h, b.id))[0];
    expect((await byNumber(h, a.id, 1)).dependsOn).toEqual([other?.id]);
    expect(stateOf(h).externalBlockers).toEqual({});
  });

  it("Blocker entfernt → Abhängigkeit weg; per API gesetzte Einträge bleiben; Abgleich auch ohne Treffer in listIssues", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    const manual = await h.task(p.id, { title: "von Hand" });
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.quine.storage.tasks.update(t2.id, { dependsOn: [manual.id, t1.id] });

    h.tracker.issues.length = 0; // listIssues liefert nichts mehr
    h.tracker.blockers[id(2)] = [];
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).dependsOn).toEqual([manual.id]);
    expect(stateOf(h).ticketDeps).toEqual({});
  });

  it("ein Eintrag, der schon von Hand gesetzt ist, bleibt auch nach Entfernen im Ticket", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1), issue(2));
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.quine.storage.tasks.update(t2.id, { dependsOn: [t1.id] });
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    h.tracker.blockers[id(2)] = [];
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).dependsOn).toEqual([t1.id]);
  });

  it("ein Blocker, der das Ticket selbst ist, wird ignoriert", async () => {
    const h = await setup();
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    expect(t1.dependsOn).toEqual([]);
    expect(stateOf(h).externalBlockers).toEqual({});
    expect(errors(h)).toEqual([]);
  });

  it("Blocker mit abgebrochener Aufgabe blockiert weiter; Warte-Kommentar und API nennen den Zustand", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1), true)];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.queued(t1.id);
    await h.queued(t2.id);
    await h.api("POST", `/api/tasks/${t1.id}/cancel`, {});
    await h.quine.intake.pollOnce();
    expect(waitingComments(h).at(-1)).toContain("Wartet auf #1 (abgebrochen).");
    expect(await buildClaim(h)).toBeUndefined();
    expect((await h.getTask(t2.id)).blockedBy).toEqual([{ id: t1.id, status: "cancelled", ignorable: true }]);
  });
});

describe("Abhängigkeiten aus dem Ticket: externe Blocker", () => {
  it("geschlossen → erfüllt, der Build läuft; offen → externalBlockers in intake.json, kein Build, bis er geschlossen ist", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker("other/lib#9"), blocker("other/lib#8", true)];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    expect(t1.dependsOn).toEqual([]);
    expect(stateOf(h).externalBlockers).toEqual({ [t1.id]: ["other/lib#9"] });
    expect((await h.getTask(t1.id)).externalBlockers).toEqual(["other/lib#9"]);

    await h.queued(t1.id); // Planen war erlaubt
    expect(await buildClaim(h)).toBeUndefined();
    await h.quine.intake.pollOnce();
    expect(waitingComments(h)).toHaveLength(1);
    expect(waitingComments(h)[0]).toContain("Wartet auf other/lib#9 (offen).");
    expect(await buildClaim(h)).toBeUndefined();

    h.tracker.blockers[id(1)] = [blocker("other/lib#9", true)];
    expect(await buildClaim(h)).toBeUndefined(); // erst der nächste Durchlauf hebt es auf
    await h.quine.intake.pollOnce();
    expect(stateOf(h).externalBlockers).toEqual({});
    expect((await h.getTask(t1.id)).externalBlockers).toEqual([]);
    // Der Blocker wurde erst nach dem Plan geschlossen: der Plan wird neu erstellt (Nachtrag zu Entscheidung 0020), dann läuft der Build.
    expect((await fresh(h, t1.id)).status).toBe("planning");
    await h.queued(t1.id);
    expect((await buildClaim(h))?.task.id).toBe(t1.id);
    expect(errors(h)).toEqual([]);
  });

  it("Warte-Kommentar auch bei approved (Stufe suggest); Nummern im selben Repo verkürzt, fremde mit voller externalId, Mentions entschärft", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "suggest" });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker(id(5)), blocker("owner/@evil#5")];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    await h.planned(t1.id);
    const plan = await planId(h, t1.id);
    await h.api("POST", `/api/plans/${plan}/approve`, {});
    expect((await fresh(h, t1.id)).status).toBe("approved");
    await h.quine.intake.pollOnce();
    expect(waitingComments(h)).toHaveLength(1);
    expect(waitingComments(h)[0]).toContain("Wartet auf #5 (offen), owner/@​evil#5 (offen).");
  });

  it("Warte-Kommentar genau einmal je Stand: gleiche Blocker → keiner mehr (auch nach Neustart), geänderte Blocker → neuer", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const p = await trackerProject(h1, { automation: "semi-auto" });
    await planEarly(h1, p.id);
    h1.tracker.issues.push(issue(1));
    h1.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    await h1.quine.intake.pollOnce();
    const t1 = await byNumber(h1, p.id, 1);
    await h1.queued(t1.id);
    await h1.quine.intake.pollOnce();
    await h1.quine.intake.pollOnce();
    expect(waitingComments(h1)).toHaveLength(1);
    await h1.quine.close();

    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1));
    h2.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    await h2.quine.intake.pollOnce();
    await h2.quine.intake.pollOnce();
    expect(waitingComments(h2)).toHaveLength(0);

    h2.tracker.blockers[id(1)] = [blocker("other/lib#9"), blocker("other/lib#10")];
    await h2.quine.intake.pollOnce();
    await h2.quine.intake.pollOnce();
    expect(waitingComments(h2)).toHaveLength(1);
    expect(waitingComments(h2)[0]).toContain("Wartet auf other/lib#10 (offen), other/lib#9 (offen).");
  });
});

describe("Abhängigkeiten aus dem Ticket: Kreise", () => {
  it.each([
    ["A↔B", 2],
    ["A→B→C→A", 3],
  ])("%s: der Kreis wird nicht übernommen, ein server.error, genau ein Kommentar auch nach mehreren Durchläufen", async (_name, size) => {
    const h = await setup();
    const p = await trackerProject(h);
    for (let n = 1; n <= size; n++) {
      h.tracker.issues.push(issue(n));
      h.tracker.blockers[id(n)] = [blocker(id((n % size) + 1))];
    }
    for (let i = 0; i < 3; i++) await h.quine.intake.pollOnce();
    await settle(h);

    const tasks = await tasksOf(h, p.id);
    const edges = tasks.reduce((sum, t) => sum + t.dependsOn.length, 0);
    expect(edges).toBe(size - 1); // genau die Kante, die den Kreis schließen würde, fehlt
    const cyc = errors(h).filter((e) => /Kreis/.test(e.message));
    expect(cyc).toHaveLength(1);
    expect(cycleComments(h)).toHaveLength(1);
    expect(cycleComments(h)[0]).toContain("Kreis");
  });

  it("berücksichtigt per API gesetzte Einträge anderer Projekte", async () => {
    const h = await setup();
    const a = await trackerProject(h);
    const other = await h.project({ name: "Anderes" });
    h.tracker.issues.push(issue(1), issue(2));
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, a.id, 1);
    const t2 = await byNumber(h, a.id, 2);
    const foreign = await h.task(other.id, { title: "fremd", dependsOn: [t1.id] });
    await h.quine.storage.tasks.update(t2.id, { dependsOn: [foreign.id] });
    h.tracker.blockers[id(1)] = [blocker(id(2))]; // 1 → 2 → fremd → 1
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t1.id)).dependsOn).toEqual([]);
    expect(cycleComments(h)).toHaveLength(1);
  });
});

describe("Abhängigkeiten aus dem Ticket: Sonderfälle", () => {
  it("ab running keine Änderung an dependsOn, externalBlockers und ticketDeps (Einträge werden aufgeräumt)", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker("other/lib#9", true)];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    await h.queued(t1.id);
    await buildClaim(h);
    expect((await fresh(h, t1.id)).status).toBe("running");
    const calls = callsOf(h, "listBlockers").length;

    h.tracker.blockers[id(1)] = [blocker("other/lib#9"), blocker(id(2))];
    h.tracker.issues.push(issue(2));
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t1.id)).dependsOn).toEqual([]);
    expect(stateOf(h).externalBlockers).toEqual({});
    expect(callsOf(h, "listBlockers").filter((c) => c["externalId"] === id(1))).toHaveLength(calls);
  });

  it("Tracker ohne listBlockers verhält sich wie bisher: kein Aufruf, nichts blockiert", async () => {
    const h = await setup({ trackerWithoutBlockers: true });
    const p = await trackerProject(h, { automation: "semi-auto" });
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    await h.queued(t1.id);
    expect(callsOf(h, "listBlockers")).toEqual([]);
    expect((await buildClaim(h))?.task.id).toBe(t1.id);
    expect(errors(h)).toEqual([]);
  });

  it("Tracker-Fehler bei listBlockers: server.error, bisheriger Stand bleibt, since rückt vor, der nächste Durchlauf wiederholt; andere Aufgaben laufen weiter", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    expect((await fresh(h, t2.id)).dependsOn).toEqual([t1.id]);

    h.tracker.blockers[id(2)] = [];
    h.tracker.listBlockersError = "Blocker kaputt";
    await h.quine.intake.pollOnce();
    expect(errors(h).some((e) => e.message.includes("Blocker kaputt"))).toBe(true);
    expect(errors(h).some((e) => /Abgleich der Blocker/.test(e.message))).toBe(true); // der Durchlauf gilt als fehlgeschlagen
    expect((await fresh(h, t2.id)).dependsOn).toEqual([t1.id]);
    expect(callsOf(h, "listBlockers")).toHaveLength(4); // beide Aufgaben wurden versucht
    expect(JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8")).since).toHaveProperty(p.id);

    h.tracker.listBlockersError = undefined;
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).dependsOn).toEqual([]);
  });

  it("höchstens 50 listBlockers-Aufrufe je Projekt und Durchlauf, die übrigen im nächsten; die Grenze wird einmal gemeldet", async () => {
    const h = await setup();
    await trackerProject(h);
    for (let n = 1; n <= 55; n++) h.tracker.issues.push(issue(n));
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "listBlockers")).toHaveLength(50);
    await h.quine.intake.pollOnce();
    const second = callsOf(h, "listBlockers").slice(50);
    expect(second).toHaveLength(50);
    // Wer noch nie abgeglichen war, kommt zuerst dran.
    expect(new Set(second.slice(0, 5).map((c) => c["externalId"]))).toEqual(new Set([51, 52, 53, 54, 55].map(id)));
    expect(errors(h).filter((e) => /höchstens 50/.test(e.message))).toHaveLength(1);
  });

  it("fail closed: nach einem Neustart mit beschädigter oder leerer intake.json baut die Aufgabe erst nach dem ersten Abgleich", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const p = await trackerProject(h1, { automation: "semi-auto" });
    h1.tracker.issues.push(issue(1));
    await h1.quine.intake.pollOnce();
    const t1 = await byNumber(h1, p.id, 1);
    await h1.queued(t1.id);
    await h1.quine.close();

    writeFileSync(join(dataDir, "intake.json"), "{das ist kein JSON");
    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1));
    h2.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    expect(await buildClaim(h2)).toBeUndefined(); // noch nie abgeglichen
    await h2.quine.intake.pollOnce();
    expect(await buildClaim(h2)).toBeUndefined(); // jetzt bekannt: offener externer Blocker
    h2.tracker.blockers[id(1)] = [];
    await h2.quine.intake.pollOnce();
    expect((await buildClaim(h2))?.task.id).toBe(t1.id); // Abgleich ohne Blocker → Build läuft
  });

  it("fail closed: ein Fehler beim ersten Abgleich lässt die Aufgabe blockiert, bis er gelingt; ein Fehler danach behält den letzten Stand", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1));
    h.tracker.listBlockersError = "weg";
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    await h.queued(t1.id);
    expect(await buildClaim(h)).toBeUndefined();
    h.tracker.listBlockersError = undefined;
    await h.quine.intake.pollOnce();
    h.tracker.listBlockersError = "wieder weg";
    await h.quine.intake.pollOnce();
    expect((await buildClaim(h))?.task.id).toBe(t1.id); // letzter erfolgreicher Stand: keine Blocker
  });

  it("bei abgeschalteter Ticket-Annahme (intakePollMs=0) gibt es keine Blocker-Prüfung; der Hinweis im Log kommt einmal", async () => {
    const lines: string[] = [];
    const logger: Logger = { debug() {}, info: (m) => void lines.push(m), warn() {}, error() {} };
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const p = await trackerProject(h1, { automation: "semi-auto", maxParallelRuns: 4 });
    h1.tracker.issues.push(issue(1), issue(2));
    await h1.quine.intake.pollOnce();
    const t1 = await byNumber(h1, p.id, 1);
    const t2 = await byNumber(h1, p.id, 2);
    await h1.queued(t1.id);
    await h1.queued(t2.id);
    await h1.quine.close();

    const h = await setup({ config: { ...config, intakePollMs: 0 }, logger });
    h.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    expect((await buildClaim(h))?.task.id).toBe(t1.id); // nie abgeglichen, trotzdem nicht blockiert
    expect((await buildClaim(h))?.task.id).toBe(t2.id);
    expect(lines.filter((l) => /externe Blocker werden nicht geprüft/.test(l))).toHaveLength(1);
  });
});

describe("intake.json: neue Felder", () => {
  const withState = async (content: unknown) => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "intake.json"), JSON.stringify(content));
    const h = await setup({ config: { dataDir } });
    return h;
  };

  it("eine Datei ohne die neuen Felder wird geladen (leere Werte) und der Zustand bleibt erhalten", async () => {
    const h = await withState({ version: 1, since: { p1: "2026-12-01T00:00:00.000Z" }, outbox: [], reported: ["a"], planCommentAt: {} });
    expect(await h.quine.intake.externalBlockersOf("x")).toEqual([]);
    await trackerProject(h);
    await h.quine.intake.pollOnce();
    const state = stateOf(h) as unknown as { since: Record<string, string>; reported: string[]; externalBlockers: object; ticketDeps: object };
    expect(state.since["p1"]).toBe("2026-12-01T00:00:00.000Z");
    expect(state.reported).toEqual(["a"]);
    expect(state.externalBlockers).toEqual({});
    expect(state.ticketDeps).toEqual({});
  });

  it("eine Datei mit den neuen Feldern wird geladen; Unbrauchbares wird ignoriert", async () => {
    const h = await withState({ version: 1, since: {}, outbox: [], reported: [], planCommentAt: {}, externalBlockers: { t1: ["o/r#1"], t2: "kaputt", t3: [1] }, ticketDeps: { t1: ["a"], t4: 5 } });
    expect(await h.quine.intake.externalBlockersOf("t1")).toEqual(["o/r#1"]);
    expect(await h.quine.intake.externalBlockersOf("t2")).toEqual([]);
    expect(await h.quine.intake.externalBlockersOf("t3")).toEqual([]);
  });
});

// ---- Planung wartet, veralteter Plan (Nachtrag zu Entscheidung 0020) ---------------

const replanComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("<!-- quine:replan"));
const planWaitComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("Plane, sobald"));
/** Die Abhängigkeit ist erst nach dem Plan erledigt: `done` mit späterem `updatedAt` (ohne Statusereignis, nur der Abgleich merkt es). */
const finishLater = async (h: Harness, taskId: string) => {
  await sleep(5); // sicher nach dem Ende des Plan-Laufs
  await h.quine.storage.tasks.update(taskId, { status: "done", updatedAt: new Date().toISOString() });
};

describe("Planung wartet auf Abhängigkeiten: Warte-Kommentar vor dem Plan", () => {
  it("genau einmal je Stand; ein geänderter Stand (abgebrochen) bringt einen neuen; die Aufgabe bleibt in planning", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    expect(t2.status).toBe("planning");
    expect(planWaitComments(h)).toHaveLength(1);
    expect(planWaitComments(h)[0]).toContain("Plane, sobald #1 gemergt ist");
    expect(planWaitComments(h)[0]).toContain(`task=${t2.id}`);
    expect(callsOf(h, "comment").find((c) => String(c["body"]).includes("Plane, sobald"))?.["externalId"]).toBe(id(2));
    expect((await h.claim({ kinds: ["plan"] }))?.task.id).toBe(t1.id); // nur #1 wird geplant
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();

    await h.api("POST", `/api/tasks/${t1.id}/cancel`, {});
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(planWaitComments(h)).toHaveLength(2);
    expect(planWaitComments(h)[1]).toContain("Plane, sobald #1 gemergt ist (abgebrochen)");
    expect(errors(h)).toEqual([]);
  });

  it("externe Blocker: „geschlossen ist“; kein Warte-Kommentar mit deps.planEarly = on", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    const early = await trackerProject(h, { automation: "semi-auto", name: "früh", repoUrl: "https://example.test/acme/early" });
    await planEarly(h, early.id);
    h.tracker.issues.push(issue(1), issue(7, { project: "acme/early", externalId: "acme/early#7", url: "https://example.test/acme/early/issues/7" }));
    h.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    h.tracker.blockers["acme/early#7"] = [blocker("other/lib#9")];
    await h.quine.intake.pollOnce();
    expect(planWaitComments(h)).toHaveLength(1);
    expect(planWaitComments(h)[0]).toContain("Plane, sobald other/lib#9 geschlossen ist");
    expect(planWaitComments(h)[0]).toContain(`task=${(await byNumber(h, p.id, 1)).id}`);
    expect(await h.claim({ kinds: ["plan"] })).toMatchObject({ task: { projectId: early.id } }); // früh: sofort geplant, kein Warte-Kommentar
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
  });

  it("fail closed: bis zum ersten erfolgreichen Abgleich wird nicht geplant", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    h.tracker.issues.push(issue(1));
    h.tracker.listBlockersError = "weg";
    await h.quine.intake.pollOnce().catch(() => undefined);
    const t1 = await byNumber(h, p.id, 1);
    expect(await h.claim({ kinds: ["plan"] })).toBeUndefined();
    h.tracker.listBlockersError = undefined;
    await h.quine.intake.pollOnce();
    expect((await h.claim({ kinds: ["plan"] }))?.task.id).toBe(t1.id);
  });
});

describe("Veralteter Plan: replan", () => {
  /** #2 hängt von #1 ab; #2 ist (deps.planEarly an) geplant und steht im Status `state`. */
  async function planned(h: Harness, state: "awaiting-approval" | "approved" | "queued") {
    const p = await trackerProject(h, { automation: state === "approved" ? "suggest" : "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.planned(t1.id);
    await h.planned(t2.id);
    if (state !== "awaiting-approval") await h.api("POST", `/api/plans/${await planId(h, t2.id)}/approve`, {});
    expect((await fresh(h, t2.id)).status).toBe(state);
    return { p, t1, t2 };
  }

  for (const state of ["awaiting-approval", "approved", "queued"] as const) {
    it(`${state}: Abhängigkeit erst nach dem Plan erledigt → replan, Kommentar genau einmal, neuer Plan bekommt neuen Plan-Kommentar`, async () => {
      const h = await setup();
      const { t1, t2 } = await planned(h, state);
      const oldPlan = await planId(h, t2.id);
      await h.quine.intake.pollOnce();
      expect(replanComments(h)).toHaveLength(0); // #1 ist noch offen

      await finishLater(h, t1.id);
      await h.quine.intake.pollOnce();
      await h.quine.intake.pollOnce();
      expect((await fresh(h, t2.id)).status).toBe("planning");
      expect(replanComments(h)).toHaveLength(1);
      expect(replanComments(h)[0]).toContain("Plan wird neu erstellt, weil #1 inzwischen gemergt ist");
      expect(replanComments(h)[0]).toContain(`task=${t2.id}`);
      expect(callsOf(h, "comment").find((c) => String(c["body"]).includes("quine:replan"))?.["externalId"]).toBe(id(2));
      expect(h.tracker.calls.filter((c) => c["method"] === "setStatus" && c["externalId"] === id(2)).at(-1)?.["status"]).toBe("planning");
      expect(ofType(h.events, "task.status").filter((e) => e.taskId === t2.id).at(-1)).toMatchObject({ via: "replan", status: "planning" });

      // Der alte Plan ist nicht mehr freigebbar (Status planning → 409); sein Kommentar kommt nicht noch einmal.
      const stale = await h.api<{ error?: { code?: string } }>("POST", `/api/plans/${oldPlan}/approve`, {});
      expect(stale.status).toBe(409);
      expect((await fresh(h, t2.id)).status).toBe("planning");
      // Der ersetzte Plan ist vom System abgelehnt, auch wenn er freigegeben war.
      expect((await h.quine.storage.plans.get(oldPlan))?.approval).toMatchObject({ by: "system", decision: "rejected", comment: "veraltet: #1" });

      // Scheitert die neue Planung, führt retry nicht mit dem alten Plan nach queued.
      if (state !== "awaiting-approval") {
        await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, t2.id, "step-failed", out));
        const retried = await h.api<Task>("POST", `/api/tasks/${t2.id}/retry`);
        expect(retried.json.status).toBe("planning");
      }
      const planComments = (): number => bodies(h).filter((b) => b.includes("<!-- quine:plan")).length;
      const before = planComments();

      await h.planned(t2.id);
      await h.quine.intake.pollOnce();
      expect((await fresh(h, t2.id)).status).toBe("awaiting-approval");
      expect(planComments()).toBe(before + 1); // genau ein neuer Plan-Kommentar, zum neuen Plan
      expect(await planId(h, t2.id)).not.toBe(oldPlan);
      expect(replanComments(h)).toHaveLength(1); // der neue Plan ist nach #1 fertig: nichts mehr zu ersetzen
      expect(errors(h)).toEqual([]);
    });
  }

  it("über das Statusereignis done (ohne Abgleich): Aufgaben, die davon abhängen, planen neu, mit Kommentar; ein zweiter Auslöser ergibt einen zweiten", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1), issue(2), issue(3));
    h.tracker.blockers[id(3)] = [blocker(id(1)), blocker(id(2))];
    await h.quine.intake.pollOnce();
    const [t1, t2, t3] = [await byNumber(h, p.id, 1), await byNumber(h, p.id, 2), await byNumber(h, p.id, 3)];
    for (const t of [t1, t2, t3]) await h.queued(t.id);
    const merge = (taskId: string) => h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, taskId, "merged", out));
    // #1 und #2 bauen und mergen
    for (const t of [t1, t2]) {
      const claim = await buildClaim(h);
      expect(claim?.task.id).toBe(t.id);
      await finishBuild(h, claim);
      await merge(t.id);
      await settle(h);
      await h.planned(t3.id).catch(() => undefined); // erst nach dem ersten Merge ist #3 wieder in planning
      await settle(h);
    }
    expect(replanComments(h).length).toBeGreaterThanOrEqual(1);
    expect(replanComments(h)[0]).toContain("Plan wird neu erstellt, weil #1 inzwischen gemergt ist");
    expect(replanComments(h).at(-1)).toContain("Plan wird neu erstellt, weil #2 inzwischen gemergt ist");
    expect(replanComments(h)).toHaveLength(2);
  });

  it("ohne Ticket-Abgleich und ohne Tracker: done der Abhängigkeit setzt eine geplante Aufgabe zurück nach planning", async () => {
    const h = await setup();
    const p = await h.project({ automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    const a = await h.task(p.id, { title: "A" });
    const b = await h.task(p.id, { title: "B", dependsOn: [a.id] });
    await h.queued(a.id);
    await h.planned(b.id);
    const claim = await buildClaim(h);
    expect(claim?.task.id).toBe(a.id);
    await finishBuild(h, claim);
    expect((await fresh(h, b.id)).status).toBe("awaiting-approval");
    await h.quine.uow.run((tx, out) => h.quine.workflow.apply(tx, a.id, "merged", out));
    await settle(h);
    expect((await fresh(h, b.id)).status).toBe("planning");
  });

  it("externer Blocker erst nach dem Plan geschlossen → replan mit Kommentar „… geschlossen ist“ beim Abgleich", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    await h.planned(t1.id);
    await settle(h);
    expect(stateOf(h)).toMatchObject({ planExternal: { [t1.id]: ["other/lib#9"] } });
    await h.quine.intake.pollOnce();
    expect(replanComments(h)).toHaveLength(0);

    h.tracker.blockers[id(1)] = [blocker("other/lib#9", true)];
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t1.id)).status).toBe("planning");
    expect(replanComments(h)).toHaveLength(1);
    expect(replanComments(h)[0]).toContain("Plan wird neu erstellt, weil other/lib#9 inzwischen geschlossen ist");
    expect((stateOf(h) as unknown as { planExternal: Record<string, string[]> }).planExternal).toEqual({});
  });

  it("ab running, in-review und done keine Änderung", async () => {
    for (const status of ["running", "in-review", "done"] as const) {
      const h = await setup();
      const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
      await planEarly(h, p.id);
      h.tracker.issues.push(issue(1), issue(2));
      await h.quine.intake.pollOnce();
      const t1 = await byNumber(h, p.id, 1);
      const t2 = await byNumber(h, p.id, 2);
      await h.planned(t1.id);
      await h.queued(t2.id);
      await h.quine.storage.tasks.update(t2.id, { status, dependsOn: [t1.id] });
      await finishLater(h, t1.id);
      const task = await fresh(h, t2.id);
      expect(await h.quine.intake.checkStalePlan(task)).toBe(false);
      await h.quine.intake.pollOnce();
      expect((await fresh(h, t2.id)).status).toBe(status);
      expect(replanComments(h)).toHaveLength(0);
    }
  });

  it("queued mit wartendem oder laufendem Build-Lauf bleibt unverändert", async () => {
    for (const runStatus of ["queued", "running"] as const) {
      const h = await setup();
      const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
      await planEarly(h, p.id);
      h.tracker.issues.push(issue(1), issue(2));
      await h.quine.intake.pollOnce();
      const t1 = await byNumber(h, p.id, 1);
      const t2 = await byNumber(h, p.id, 2);
      await h.planned(t1.id);
      await h.queued(t2.id);
      const claim = await buildClaim(h); // Build-Lauf für #2 (claim ohne Start: Lauf queued)
      expect(claim?.task.id).toBe(t2.id);
      if (runStatus === "running") await h.quine.storage.runs.update(claim?.run.id ?? "", { status: "running" });
      await h.quine.storage.tasks.update(t2.id, { dependsOn: [t1.id], status: "queued" });
      await finishLater(h, t1.id);
      await h.quine.intake.pollOnce();
      expect((await fresh(h, t2.id)).status).toBe("queued");
      expect(replanComments(h)).toHaveLength(0);
    }
  });

  it("eine Abhängigkeit, die schon vor dem Plan erledigt war, löst kein replan aus", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto" });
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.quine.storage.tasks.update(t1.id, { status: "done" });
    await h.quine.intake.pollOnce();
    await h.planned(t2.id);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).status).toBe("awaiting-approval");
    expect(replanComments(h)).toHaveLength(0);
  });
});

describe("intake.json: planExternal", () => {
  it("fehlt das Feld, gilt es als leer; ein vorhandenes wird geladen, Unbrauchbares ignoriert, Einträge erledigter Aufgaben werden aufgeräumt", async () => {
    const dataDir = tempDir();
    writeFileSync(join(dataDir, "intake.json"), JSON.stringify({ version: 1, since: {}, outbox: [], reported: [] }));
    const h = await setup({ config: { dataDir, dbPath: join(dataDir, "quine.db") } });
    const p = await trackerProject(h, { automation: "semi-auto" });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1));
    h.tracker.blockers[id(1)] = [blocker("other/lib#9")];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    await h.planned(t1.id);
    await settle(h);
    expect(stateOf(h)).toMatchObject({ planExternal: { [t1.id]: ["other/lib#9"] } });
    await h.quine.storage.tasks.update(t1.id, { status: "cancelled" });
    await h.quine.intake.pollOnce();
    expect((stateOf(h) as unknown as { planExternal: Record<string, string[]> }).planExternal).toEqual({});
  });
});

// ---- Neustart per Label quine:neustart (Entscheidung 0025) ---------------------------------------

const NEUSTART = "quine:neustart";

/** Aufgabe aus dem Tracker, die abgebrochen wurde (Status `cancelled`, Hinweis im Ticket gesendet). */
async function cancelledTask(h: Harness, over: Record<string, unknown> = {}): Promise<Task> {
  const { task } = await awaiting(h, over);
  expect((await h.api("POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
  await settle(h);
  return h.getTask(task.id);
}
const restartHints = (h: Harness): string[] => bodies(h).filter((b) => b.includes("Neu starten mit dem Label"));

describe("Neustart per Label: Hinweis im Ticket", () => {
  it("einmal je Ende, mit Markierung; ein zweites Ende bekommt wieder einen Hinweis", async () => {
    const h = await setup();
    const task = await cancelledTask(h);
    expect(restartHints(h)).toHaveLength(1);
    expect(restartHints(h)[0]).toContain(`Neu starten mit dem Label \`${NEUSTART}\``);
    expect(restartHints(h)[0]).toContain(`<!-- quine:restart-hint task=${task.id}`);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(restartHints(h)).toHaveLength(1);

    await sleep(5);
    expect((await h.api("POST", `/api/tasks/${task.id}/retry`, {})).status).toBe(200);
    await sleep(5);
    expect((await h.api("POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
    await settle(h);
    expect(restartHints(h)).toHaveLength(2);
  });

  it("auch bei failed; ohne Label-Unterstützung des Trackers kein Hinweis", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    await h.quine.storage.tasks.update(task.id, { status: "failed", updatedAt: new Date().toISOString() });
    await (h.quine as unknown as { intake: { onStatus(id: string, status: string): Promise<void> } }).intake.onStatus(task.id, "failed");
    await settle(h);
    expect(restartHints(h)).toHaveLength(1);

    const plain = await setup({ trackerWithoutLabelDecision: true });
    await cancelledTask(plain);
    expect(restartHints(plain)).toHaveLength(0);
  });
});

describe("Neustart per Label: Merge nach failed", () => {
  it("failed → done über merged: ein noch nicht gesendeter Hinweis „Neu starten“ entfällt, der Status wird nachgezogen", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    const intake = (h.quine as unknown as { intake: { onStatus(id: string, status: string): Promise<void> } }).intake;
    h.tracker.commentError = "HTTP 500"; // der Hinweis bleibt in der Warteschlange liegen
    await h.quine.storage.tasks.update(task.id, { status: "failed", updatedAt: new Date().toISOString() });
    await intake.onStatus(task.id, "failed");
    const attempts = restartHints(h).length; // der Fake zeichnet auch den gescheiterten Versuch auf
    expect(attempts).toBe(1);
    h.tracker.commentError = undefined;
    await h.quine.storage.tasks.update(task.id, { status: "done", updatedAt: new Date().toISOString() });
    await intake.onStatus(task.id, "done");
    await settle(h);
    expect(restartHints(h)).toHaveLength(attempts); // nicht erneut gesendet
    expect(settledStatuses(h, 0).at(-1)).toBe("done");
  });
});

describe("Neustart per Label: Annahme", () => {
  it("Label vor dem Ende gesetzt zählt nicht und wird entfernt", async () => {
    const h = await setup();
    const task = await cancelledTask(h);
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "alice", -60_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    expect((await h.getTask(task.id)).status).toBe("cancelled");
    expect(settledStatuses(h, from)).toEqual(["cancelled"]);
    expect(errors(h)).toEqual([]);
  });

  it("Label ohne abrufbares Ereignis: Fehler, Label bleibt, nächster Durchlauf versucht es erneut", async () => {
    const h = await setup();
    const task = await cancelledTask(h);
    setLabels(h, NEUSTART);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    expect(errors(h)).toHaveLength(1);
    expect(settledStatuses(h, from)).toEqual([]);
    setEvents(h, [labelEvent(NEUSTART, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await h.getTask(task.id)).status).toBe("planning");
  });

  it("gültiges Label bei cancelled: neuer Plan (auch mit freigegebenem Plan), Label wird entfernt", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    expect((await h.api("POST", `/api/plans/${await planId(h, task.id)}/approve`, {})).status).toBe(200);
    expect((await h.api("POST", `/api/tasks/${task.id}/cancel`, {})).status).toBe(200);
    await settle(h);
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "alice", 10_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    await settle(h);
    expect((await h.getTask(task.id)).status).toBe("planning");
    expect(settledStatuses(h, from)).toContain("planning");
    expect(errors(h)).toEqual([]);
  });

  it("gültiges Label bei failed: Wirkung wie „Erneut versuchen“ (ohne freigegebenen Plan: planning)", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    await h.quine.storage.tasks.update(task.id, { status: "failed", updatedAt: new Date().toISOString() });
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await h.getTask(task.id)).status).toBe("planning");
  });

  it("Kommentar desselben Logins nach dem Ende landet entschärft und begrenzt im Aufgabentext", async () => {
    const h = await setup();
    const task = await cancelledTask(h);
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "alice", 20_000)]);
    setComments(h, [
      comment(1, "alice", -60_000, "alter Kommentar vor dem Ende"),
      comment(2, "bob", 5_000, "Kommentar eines anderen"),
      comment(3, "alice", 10_000, `Bitte @bob anpingen <!-- versteckt --> ${"y".repeat(30_000)}`),
    ]);
    await h.quine.intake.pollOnce();
    const after = await h.getTask(task.id);
    expect(after.status).toBe("planning");
    const section = after.body.slice(after.body.indexOf("Hinweis beim Neustart"));
    expect(section).toContain("Hinweis beim Neustart");
    expect(section).toContain("Bitte");
    expect(section).not.toContain("alter Kommentar");
    expect(section).not.toContain("eines anderen");
    expect(section).not.toContain("<!-- versteckt");
    expect(section).not.toMatch(/(^|\s)@bob/);
    expect(section.length).toBeLessThan(20_300);
  });

  it("nicht berechtigt: Hinweis „darf nicht neu starten“ genau einmal, Label entfernt, Aufgabe bleibt", async () => {
    const h = await setup(withApprovers(["Bob"]));
    h.tracker.applyStatusLabels = false; // das Label bleibt stehen: Der Test zählt die setStatus-Aufrufe
    const task = await cancelledTask(h);
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "mallory", 10_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    const denied = bodies(h).filter((b) => b.includes("darf nicht neu starten"));
    expect(denied).toHaveLength(1);
    expect(denied[0]).toContain("@mallory darf nicht neu starten.");
    expect(settledStatuses(h, from)).toEqual(["cancelled", "cancelled"]);
    expect((await h.getTask(task.id)).status).toBe("cancelled");
  });

  it("Label bei anderem Status wird nur entfernt", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "alice", 10_000)]);
    const from = h.tracker.calls.length;
    await h.quine.intake.pollOnce();
    expect((await h.getTask(task.id)).status).toBe("awaiting-approval");
    expect(settledStatuses(h, from)).toEqual(["awaiting-approval"]);
    expect(callsOf(h, "listLabelEvents")).toHaveLength(0);
  });
});

describe("Entscheidung per Label: aktueller Labelstand in jeder Runde", () => {
  const capture = () => {
    const lines: { level: string; message: string }[] = [];
    const logger: Logger = {
      debug() {},
      info: (message) => void lines.push({ level: "info", message }),
      warn: (message) => void lines.push({ level: "warn", message }),
      error: (message) => void lines.push({ level: "error", message }),
    };
    return { lines, logger };
  };
  /** Issue ändert `updatedAt` nicht (wie ein Label-Ereignis, das `since` verpasst hat): die `since`-Abfrage liefert es nicht. */
  const quiet = async (opts: Record<string, unknown> = {}) => {
    const log = capture();
    const h = await setup({ logger: log.logger, ...opts });
    h.tracker.respectSince = true;
    return { h, ...log };
  };

  it("Label gesetzt, `since` liefert das Issue nicht mehr: die Runde übernimmt die Freigabe trotzdem (Info-Log), ohne `since` abgefragt", async () => {
    const { h, lines } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    await h.quine.intake.pollOnce(); // `since` rückt über das Issue hinaus
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ by: "github:alice", decision: "approved" });
    expect(listCalls(h).at(-1)?.["query"]).not.toHaveProperty("since");
    expect(lines.filter((l) => l.level === "info" && l.message.includes(FREIGEBEN))).toHaveLength(1);
  });

  it("keine zusätzliche Abfrage ohne Aufgaben, die auf eine Entscheidung warten", async () => {
    const { h } = await quiet();
    await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(listCalls(h).filter((c) => !("since" in (c["query"] as object)))).toHaveLength(1); // nur die allererste Runde
  });

  it("eine Runde schlägt fehl (listLabelEvents wirft): die nächste Runde übernimmt die Freigabe", async () => {
    const { h } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    h.tracker.listLabelEventsError = "kaputt";
    await h.quine.intake.pollOnce();
    expect(errors(h).length).toBeGreaterThan(0);
    expect(await approvalOf(h, task.id)).toBeUndefined();
    h.tracker.listLabelEventsError = undefined;
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved" });
  });

  it("eine Runde schlägt bei listIssues fehl: die nächste Runde übernimmt das Label", async () => {
    const { h } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    await h.quine.intake.pollOnce();
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    h.tracker.listError = "Netz weg";
    await h.quine.intake.pollOnce();
    h.tracker.listError = undefined;
    expect(await approvalOf(h, task.id)).toBeUndefined();
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved" });
  });

  it("Label vor dem Plan gesetzt: gilt nicht, Warnung mit Grund (einmal), keine Entscheidung", async () => {
    const { h, lines } = await quiet();
    const { task } = await awaiting(h);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", -60_000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
    const warns = lines.filter((l) => l.level === "warn" && l.message.includes(FREIGEBEN));
    expect(warns).toHaveLength(1);
    expect(warns[0]?.message).toContain("vor dem Plan gesetzt");
  });

  it("Label da, Plan-Kommentar schlug zuerst fehl: nach dem Senden gilt das spätere Label", async () => {
    const { h, lines } = await quiet();
    h.tracker.commentError = "kaputt";
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    h.tracker.commentError = undefined;
    await h.quine.intake.pollOnce(); // der Plan-Kommentar geht in dieser Runde raus; das Label danach zählt
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved" });
  });

  it("mehrere Runden nacheinander: genau eine Entscheidung, ein Start, kein doppelter Kommentar", async () => {
    const { h } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    for (let i = 0; i < 4; i++) await h.quine.intake.pollOnce();
    await settle(h);
    expect(ofType(h.events, "task.status").filter((e) => e.via === "plan-approved")).toHaveLength(1);
    expect(bodies(h).filter((b) => b.includes("quine:plan"))).toHaveLength(1);
    expect((await h.getTask(task.id)).status).toBe("queued");
    expect(errors(h)).toEqual([]);
  });

  it("Freigabe per Label speichert den Kommentar vor dem Label in plan.approval.comment", async () => {
    const { h } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setComments(h, [comment(1, "alice", 1_000, "Skript nie in Sandbox ausgeführt: akzeptiert")]);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved", comment: "Skript nie in Sandbox ausgeführt: akzeptiert" });
  });

  it("Freigabe per Label ohne Kommentar: comment bleibt leer", async () => {
    const { h } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setComments(h, [comment(1, "bob", 1_000, "Fremder Kommentar")]);
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    const approval = await approvalOf(h, task.id);
    expect(approval).toMatchObject({ decision: "approved" });
    expect(approval?.comment).toBeUndefined();
  });

  it("Fehler von listComments verhindert die Freigabe nicht", async () => {
    const { h, lines } = await quiet();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    h.tracker.listCommentsError = "403 Kommentare";
    await h.quine.intake.pollOnce();
    await settle(h);
    const approval = await approvalOf(h, task.id);
    expect(approval).toMatchObject({ decision: "approved" });
    expect(approval?.comment).toBeUndefined();
    expect(lines.some((l) => l.level === "warn" && l.message.includes("Freigabe ohne Vorgabe"))).toBe(true);
  });

  it("quine:ablehnen mit Grund: Plan abgelehnt, auch wenn `since` das Issue nicht mehr liefert", async () => {
    const { h, lines } = await quiet();
    const { task } = await awaiting(h);
    await h.quine.intake.pollOnce();
    setComments(h, [comment(1, "alice", 1_000, "Bitte anders")]);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect((await h.quine.storage.plans.list({ taskId: task.id }))[0]?.approval).toMatchObject({ decision: "rejected", comment: "Bitte anders" });
    expect(lines.filter((l) => l.level === "info" && l.message.includes(ABLEHNEN))).toHaveLength(1);
  });

  it("quine:ablehnen ohne Grund: Warnung mit Grund", async () => {
    const { h, lines } = await quiet();
    const { task } = await awaiting(h);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(lines.some((l) => l.level === "warn" && l.message.includes("kein Ablehnungsgrund"))).toBe(true);
  });

  it("quine:neustart: wird übernommen, auch wenn `since` das Issue nicht mehr liefert; nur einmal", async () => {
    const { h, lines } = await quiet();
    const task = await cancelledTask(h);
    await h.quine.intake.pollOnce();
    setLabels(h, NEUSTART);
    setEvents(h, [labelEvent(NEUSTART, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect((await h.getTask(task.id)).status).toBe("planning");
    expect(lines.filter((l) => l.level === "info" && l.message.includes(NEUSTART))).toHaveLength(1);
  });
});

describe("Abhängigkeit: Schließgrund des Tickets und Ignorieren (Entscheidung 0028)", () => {
  const completed = (externalId: string) => ({ externalId, closed: true, closeReason: "completed" as const });
  const notPlanned = (externalId: string) => ({ externalId, closed: true, closeReason: "not_planned" as const });
  const endedComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("<!-- quine:dependency-ended"));
  const ticketDoneOf = (h: Harness): Record<string, string[]> => (JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8")) as { ticketDone?: Record<string, string[]> }).ticketDone ?? {};

  /** #2 hängt von #1 ab; #1 wird abgebrochen, beide sind (deps.planEarly an) geplant und #2 steht in `queued`. */
  async function cancelledBlocker(h: Harness) {
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.queued(t1.id);
    await h.queued(t2.id);
    await h.api("POST", `/api/tasks/${t1.id}/cancel`, {});
    return { p, t1, t2 };
  }

  it("Blocker cancelled, Ticket „completed“ geschlossen → erfüllt: Zustand merkt es, kein Warte- und kein Endzustand-Kommentar, der Build startet", async () => {
    const h = await setup();
    const { t1, t2 } = await cancelledBlocker(h);
    h.tracker.blockers[id(2)] = [completed(id(1))];
    await h.quine.intake.pollOnce();
    expect(ticketDoneOf(h)).toEqual({ [t2.id]: [t1.id] });
    expect(h.quine.intake.isDependencyClosedCompleted(t2.id, t1.id)).toBe(true);
    expect(endedComments(h)).toEqual([]);
    expect((await h.getTask(t2.id)).blockedBy).toEqual([]);
    // Erst nach dem Plan erfüllt: der Plan wird ersetzt (Regel 4), danach läuft der Build.
    expect((await fresh(h, t2.id)).status).toBe("planning");
    await h.queued(t2.id);
    expect((await buildClaim(h))?.task.id).toBe(t2.id);
  });

  it("Ticket „not planned“ geschlossen → nicht erfüllt, der Build wartet", async () => {
    const h = await setup();
    const { t1, t2 } = await cancelledBlocker(h);
    h.tracker.blockers[id(2)] = [notPlanned(id(1))];
    await h.quine.intake.pollOnce();
    expect(ticketDoneOf(h)).toEqual({});
    expect(h.quine.intake.isDependencyClosedCompleted(t2.id, t1.id)).toBe(false);
    expect(await buildClaim(h)).toBeUndefined();
  });

  it("Wiederöffnen nimmt die Erfüllung beim nächsten Abgleich zurück", async () => {
    const h = await setup();
    const { t2 } = await cancelledBlocker(h);
    h.tracker.blockers[id(2)] = [completed(id(1))];
    await h.quine.intake.pollOnce();
    expect(Object.keys(ticketDoneOf(h))).toEqual([t2.id]);
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    expect(ticketDoneOf(h)).toEqual({});
    expect(await buildClaim(h)).toBeUndefined();
  });

  it("Endzustand des Blockers: genau ein Kommentar je (Aufgabe, Blocker, Endzustand); nach dem Ignorieren kommt keiner mehr", async () => {
    const h = await setup();
    const { t1, t2 } = await cancelledBlocker(h);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(endedComments(h)).toHaveLength(1);
    expect(endedComments(h)[0]).toContain("#1 wurde abgebrochen; ignorieren in der Web-UI oder Ticket schließen");
    expect(endedComments(h)[0]).toContain(`task=${t2.id}`);
    expect(callsOf(h, "comment").find((c) => String(c["body"]).includes("quine:dependency-ended"))?.["externalId"]).toBe(id(2));
    expect(stateOf(h).reported).toContain(`dep-ended:${t2.id}:${t1.id}:cancelled`);

    const r = await h.api("POST", `/api/tasks/${t2.id}/ignore-dependency`, { dependencyId: t1.id });
    expect(r.status).toBe(200);
    await h.quine.intake.pollOnce();
    expect(endedComments(h)).toHaveLength(1);
    // Ignoriert nach dem Plan: der Plan wird ersetzt, danach läuft der Build.
    expect((await fresh(h, t2.id)).status).toBe("planning");
    await h.queued(t2.id);
    expect((await buildClaim(h))?.task.id).toBe(t2.id);
    expect(errors(h)).toEqual([]);
  });

  it("Ignorieren nach dem Plan: Route ersetzt den Plan (Antwort: planning), Kommentar „ignoriert“ genau einmal", async () => {
    const h = await setup();
    const { t1, t2 } = await cancelledBlocker(h);
    const r = await h.api("POST", `/api/tasks/${t2.id}/ignore-dependency`, { dependencyId: t1.id });
    expect(r.status).toBe(200);
    expect((r.json as { status: string }).status).toBe("planning");
    await h.api("POST", `/api/tasks/${t2.id}/ignore-dependency`, { dependencyId: t1.id });
    await h.quine.intake.pollOnce();
    expect(replanComments(h)).toHaveLength(1);
    expect(replanComments(h)[0]).toContain("Plan wird neu erstellt, weil #1 inzwischen ignoriert wurde");
    expect((await fresh(h, t2.id)).status).toBe("planning");
  });

  it("Ignorieren ab running: kein Replan", async () => {
    const h = await setup();
    const { t1, t2 } = await cancelledBlocker(h);
    // Ticket „completed“ erfüllt die Abhängigkeit; der Build läuft an, danach wird ignoriert (Status running → 409, kein Replan).
    await h.api("POST", `/api/tasks/${t2.id}/ignore-dependency`, { dependencyId: t1.id });
    await h.queued(t2.id);
    expect((await buildClaim(h))?.task.id).toBe(t2.id);
    const r = await h.api("POST", `/api/tasks/${t2.id}/ignore-dependency`, { dependencyId: t1.id });
    expect(r.status).toBe(200); // schon ignoriert: wirkungslos
    await h.quine.intake.pollOnce();
    expect(replanComments(h)).toHaveLength(1);
    expect((await fresh(h, t2.id)).status).toBe("running");
  });

  it("Ticket schon „completed“ geschlossen oder ignoriert → kein Kommentar zum Endzustand", async () => {
    const h = await setup();
    const { t2 } = await cancelledBlocker(h);
    h.tracker.blockers[id(2)] = [completed(id(1))];
    await h.quine.intake.pollOnce();
    expect(endedComments(h)).toEqual([]);
    expect(t2.id).toBeDefined();
  });

  it("Aufgabe ohne Ticket bekommt keinen Kommentar zum Endzustand", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const chat = await h.task(p.id, { title: "ohne Ticket", dependsOn: [t1.id] });
    await h.api("POST", `/api/tasks/${t1.id}/cancel`, {});
    await h.quine.intake.pollOnce();
    expect(endedComments(h)).toEqual([]);
    expect(chat.id).toBeDefined();
  });

  it("Replan: Abhängigkeit erst nach dem Plan per Ticket „completed“ erfüllt → Plan wird neu erstellt", async () => {
    const h = await setup();
    const p = await trackerProject(h, { automation: "semi-auto", maxParallelRuns: 4 });
    await planEarly(h, p.id);
    h.tracker.issues.push(issue(1), issue(2));
    h.tracker.blockers[id(2)] = [blocker(id(1))];
    await h.quine.intake.pollOnce();
    const t1 = await byNumber(h, p.id, 1);
    const t2 = await byNumber(h, p.id, 2);
    await h.planned(t1.id);
    await h.planned(t2.id);
    await h.api("POST", `/api/tasks/${t1.id}/cancel`, {});
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).status).toBe("awaiting-approval");
    h.tracker.blockers[id(2)] = [completed(id(1))];
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect((await fresh(h, t2.id)).status).toBe("planning");
    expect(replanComments(h)).toHaveLength(1);
    expect(replanComments(h)[0]).toContain("Plan wird neu erstellt, weil #1 inzwischen gemergt ist");
  });
});

describe("statusLabelMatches", () => {
  it("genau das Status-Label zählt; Entscheidungs-Labels, quine-prio und fremde Labels nicht", () => {
    expect(statusLabelMatches(["quine", "quine:planning"], "planning")).toBe(true);
    expect(statusLabelMatches(["bug", "quine", "quine-prio:1", "quine:planning", "quine:freigeben", "quine:ablehnen", "quine:neustart"], "planning")).toBe(true);
    expect(statusLabelMatches(["quine", "quine:planning", "quine:pause"], "planning")).toBe(true);
    expect(statusLabelMatches(["quine"], "planning")).toBe(false);
    expect(statusLabelMatches(["quine", "quine:awaiting-approval"], "planning")).toBe(false);
    expect(statusLabelMatches(["quine", "quine:planning", "quine:approved"], "planning")).toBe(false);
    expect(statusLabelMatches(["quine", "quine:freigeben"], "planning")).toBe(false);
  });
});

describe("Ticket-Annahme: Abgleich der Status-Labels", () => {
  const FULL = 30 * 60_000;
  const statusCalls = (h: Harness) => callsOf(h, "setStatus");

  it("das Label passt zum Status: kein setStatus", async () => {
    const h = await setup();
    await awaiting(h);
    expect(h.tracker.issues[0]?.labels).toContain("quine:awaiting-approval");
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([]);
    expect(errors(h)).toEqual([]);
  });

  it("von Hand entferntes oder falsches Status-Label: die nächste Runde ruft setStatus mit dem aktuellen Status auf", async () => {
    const h = await setup();
    await awaiting(h);
    h.tracker.issues[0]!.labels = ["quine", "bug"];
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([{ method: "setStatus", externalId: ID, status: "awaiting-approval" }]);
    expect(h.tracker.issues[0]?.labels).toEqual(["quine", "bug", "quine:awaiting-approval"]);

    h.tracker.issues[0]!.labels = ["quine", "quine:planning"];
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([{ method: "setStatus", externalId: ID, status: "awaiting-approval" }]);
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([]);
  });

  it("Absturz vor dem Flush (outbox leer, Label alt): nach dem Neustart zieht der erste Durchlauf nach", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h = await setup({ config });
    await awaiting(h);
    await h.quine.close();
    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1, { labels: ["quine", "quine:planning"] }));
    await h2.quine.intake.pollOnce();
    expect(statusCalls(h2)).toEqual([{ method: "setStatus", externalId: ID, status: "awaiting-approval" }]);
    await h2.quine.close();
  });

  it("voller Abgleich alle 30 Minuten über denselben listIssues-Aufruf; vorher sieht ihn since nicht", async () => {
    let clock = Date.parse("2026-12-07T10:00:00.000Z");
    const h = await setup({ now: () => new Date(clock) });
    const { task } = await awaiting(h, { automation: "semi-auto" });
    await h.api("POST", `/api/plans/${await planId(h, task.id)}/approve`, {}); // nicht mehr offen für die Entscheidung: nur der volle Abgleich erreicht das Issue
    await settle(h);
    h.tracker.respectSince = true;
    h.tracker.issues[0]!.updatedAt = "2026-12-01T10:00:00.000Z"; // seit langem unverändert
    h.tracker.issues[0]!.labels = ["quine"]; // von Hand entfernt
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([]); // since filtert das Issue weg
    expect(listCalls(h)).toHaveLength(1);

    clock += FULL;
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([{ method: "setStatus", externalId: ID, status: (await h.getTask(task.id)).status }]);
    expect(listCalls(h)).toHaveLength(2);
    expect((listCalls(h)[1]?.["query"] as { since?: string }).since).toBeUndefined();
  });

  it.each(["done", "cancelled"] as const)("von Hand wieder geöffnetes Issue einer Aufgabe im Endzustand (%s): kein setStatus", async (status) => {
    const h = await setup();
    const { task } = await awaiting(h);
    await h.quine.storage.tasks.update(task.id, { status, updatedAt: "2020-01-01T00:00:00.000Z" });
    await settle(h);
    h.tracker.issues[0]!.labels = ["quine"];
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(statusCalls(h)).toEqual([]);
    expect(errors(h)).toEqual([]);
  });

  it("offener status-Eintrag in der outbox, Chat-Aufgaben und Issues ohne Aufgabe: kein Abgleich-Aufruf", async () => {
    const h = await setup();
    const { project, task } = await awaiting(h);
    const chat = await h.task(project.id, { title: "Aus dem Chat" });
    await settle(h);
    h.tracker.calls.length = 0;
    // Issue ohne Aufgabe, das nicht angelegt werden kann
    const real = h.quine.tasks.createTaskFrom.bind(h.quine.tasks);
    h.quine.tasks.createTaskFrom = (async () => {
      throw new Error("nein");
    }) as typeof real;
    h.tracker.issues.push(issue(2, { labels: ["quine"] }));
    h.tracker.issues[0]!.labels = ["quine"];
    h.tracker.setStatusError = "Netz weg";
    await h.quine.intake.pollOnce(); // setStatus scheitert: Eintrag bleibt in der outbox
    expect(errors(h).some((e) => String(e.message).includes("Netz weg"))).toBe(true);
    const before = statusCalls(h).length;
    expect(before).toBeGreaterThan(0);
    await h.quine.intake.pollOnce();
    // je Runde nur der Flush des vorhandenen Eintrags, kein zweiter Abgleich-Eintrag
    expect(statusCalls(h).length).toBeLessThanOrEqual(before + 1);
    expect(statusCalls(h).every((c) => c["externalId"] === ID)).toBe(true);
    h.tracker.setStatusError = undefined;
    await h.quine.intake.pollOnce();
    expect(h.tracker.issues[0]?.labels).toContain("quine:awaiting-approval");
    expect(statusCalls(h).some((c) => c["externalId"] === "acme/widgets#2")).toBe(false);
    expect(task.id).not.toBe(chat.id);
  });
});

// ---- Pause per Label quine:pause ---------------------------------------------------------------

const PAUSE = "quine:pause";

describe("Pause per Label quine:pause: Web-Pause", () => {
  // Ein Test mit Aufbau in beforeAll: nimmt den Aufbau aus der Testdauer, spart aber nichts (es gibt nur diesen Test im Block).
  // Der Ausreißer von 30 s entstand unter Last des CI-Runners; ohne Last braucht der Test samt Aufbau etwa 0,2 s.
  let shared: Awaited<ReturnType<typeof setupShared>>;
  let h: Harness;
  let project: Project;
  beforeAll(async () => {
    shared = await setupShared();
    h = shared.h;
    project = await trackerProject(h);
  });
  afterAll(async () => {
    await shared.dispose();
  });

  it("Web-Pause bleibt trotz fehlendem Label", async () => {
    const { task } = await awaitingIssue(h, project, 1);
    expect((await h.api("POST", `/api/tasks/${task.id}/pause`)).status).toBe(200);
    setLabels(h);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(h.quine.taskPauses.get(task.id)?.via).toBe("web");
    setLabels(h, PAUSE);
    setEvents(h, [labelEvent(PAUSE, "alice", -1000)]);
    await h.quine.intake.pollOnce();
    expect(h.quine.taskPauses.get(task.id)?.via).toBe("web");
  });
});

describe("Pause per Label quine:pause", () => {
  it("Label setzt die Pause (Urheber github:<login>), Entfernen setzt fort; Quine entfernt das Label nie", async () => {
    const h = await setup();
    const { task } = await awaiting(h);
    const from = h.tracker.calls.length;
    setLabels(h, PAUSE);
    setEvents(h, [labelEvent(PAUSE, "alice", -1000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect((await h.getTask(task.id) as { paused?: { by: string } }).paused?.by).toBe("github:alice");
    expect(h.quine.taskPauses.get(task.id)?.via).toBe("label");
    expect(settledStatuses(h, from)).not.toContain("planning"); // setStatus lief nicht und entfernte das Label nicht
    expect(h.tracker.issues[0]?.labels).toContain(PAUSE);

    setLabels(h);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(h.quine.taskPauses.isPaused(task.id)).toBe(false);
  });

  it("nicht berechtigter Login: keine Pause, einmaliger Hinweis", async () => {
    const h = await setup(withApprovers(["alice"]));
    const { task } = await awaiting(h);
    setLabels(h, PAUSE);
    setEvents(h, [labelEvent(PAUSE, "mallory", -1000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(h.quine.taskPauses.isPaused(task.id)).toBe(false);
    expect(bodies(h).filter((b) => b.includes("darf nicht pausieren"))).toHaveLength(1);
  });

});

// ---- Plan-Kommentar nachholen, sichtbar machen ---------------------------------

type PrivIntake = { load(): Promise<{ planCommentAt: Record<string, string>; reported: string[] }>; save(): Promise<void> };

/** Wie ein Plan aus der Zeit vor den Plan-Kommentaren: Der Kommentar ist im Ticket, aber der Server hat keinen Zeitpunkt dazu. */
async function forgetPlanComment(h: Harness, plan: string): Promise<void> {
  const intake = h.quine.intake as unknown as PrivIntake;
  const st = await intake.load();
  delete st.planCommentAt[plan];
  st.reported = st.reported.filter((k) => !k.startsWith("approval:"));
  await intake.save();
}
const lateComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("nachträglich gesendet"));
const statusCalls = (h: Harness): unknown[] => callsOf(h, "setStatus").map((c) => c["status"]);

describe("Plan-Kommentar nachholen (Aufgabe in awaiting-approval ohne planCommentAt)", () => {
  it("sendet genau einen Kommentar mit Anleitung und Hinweis, setzt das Status-Label und merkt den Zeitpunkt, auch über mehrere Runden", async () => {
    const h = await setup();
    const { plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    const before = bodies(h).length;
    h.tracker.calls.length = 0;
    for (let i = 0; i < 4; i++) await h.quine.intake.pollOnce();
    await settle(h);
    expect(bodies(h)).toHaveLength(1);
    expect(before).toBe(1);
    const [body] = bodies(h);
    expect(body).toContain("Freigeben: Label `quine:freigeben` setzen.");
    expect(body).toContain("Entscheidung bitte neu setzen");
    expect(body).toContain(`<!-- quine:plan task=`);
    expect(statusCalls(h)).toContain("awaiting-approval");
    expect(h.tracker.issues[0]?.labels).toContain("quine:awaiting-approval");
    expect(Date.parse((await (h.quine.intake as unknown as PrivIntake).load()).planCommentAt[plan] ?? "")).toBeGreaterThan(Date.now() - 60_000);
    expect(errors(h)).toEqual([]);
  });

  it("ohne since-Treffer (Issue unverändert) wird trotzdem nachgeholt", async () => {
    const h = await setup();
    h.tracker.respectSince = true;
    const { plan } = await awaiting(h, { automation: "semi-auto" });
    await h.quine.intake.pollOnce(); // since rückt weiter
    await forgetPlanComment(h, plan);
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(lateComments(h)).toHaveLength(1);
  });

  it("danach greift quine:freigeben, das nach dem Kommentar gesetzt wurde", async () => {
    const h = await setup();
    const { task, plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    await h.quine.intake.pollOnce();
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "approved", by: "github:alice" });
    expect(lateComments(h)).toHaveLength(1);
  });

  it("danach greift quine:ablehnen mit Begründungskommentar", async () => {
    const h = await setup();
    const { task, plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    await h.quine.intake.pollOnce();
    setComments(h, [comment(1, "alice", 5_000, "Zu riskant")]);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", 10_000)]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toMatchObject({ decision: "rejected", comment: "Zu riskant" });
  });

  it("ein Label, das vor dem nachgeholten Kommentar gesetzt war, wird entfernt, entscheidet nichts und der Kommentar sagt, dass neu gesetzt werden muss", async () => {
    const h = await setup();
    const { task, plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    setLabels(h, ABLEHNEN);
    setEvents(h, [labelEvent(ABLEHNEN, "alice", -60_000)]);
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await approvalOf(h, task.id)).toBeUndefined();
    expect(h.tracker.issues[0]?.labels).not.toContain(ABLEHNEN);
    expect(lateComments(h)).toHaveLength(1);
    expect(lateComments(h)[0]).toContain("Labels, die vorher gesetzt wurden, gelten nicht");
    expect(statusCalls(h)).toContain("awaiting-approval");
  });

  it("Absturz zwischen Senden und Speichern: ohne Zeitpunkt wird bewusst einmal erneut gesendet (kein Ticket-Marker als Zeitquelle)", async () => {
    const h = await setup();
    const { plan } = await awaiting(h, { automation: "semi-auto" });
    setComments(h, [comment(1, "mallory", -120_000, `gefälscht <!-- quine:plan task=x plan=${plan} -->`)]);
    await forgetPlanComment(h, plan);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(lateComments(h)).toHaveLength(1);
  });

  it("schlägt der Kommentar fehl, bleibt er in der Warteschlange und kommt später genau einmal", async () => {
    const h = await setup();
    const { plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    h.tracker.commentError = "kaputt";
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    h.tracker.commentError = undefined;
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(lateComments(h)).toHaveLength(1);
  });

  it("Tracker ohne listComments/listLabelEvents: nachgeholt ohne Anleitung", async () => {
    const h = await setup({ trackerWithoutLabelDecision: true });
    const { plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(lateComments(h)).toHaveLength(1);
    expect(lateComments(h)[0]).not.toContain("Entscheiden im Ticket");
  });

  it("geschlossenes Ticket (kein Treffer in listIssues): nichts wird nachgeholt", async () => {
    const h = await setup();
    const { plan } = await awaiting(h, { automation: "semi-auto" });
    await forgetPlanComment(h, plan);
    h.tracker.issues.length = 0;
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    expect(bodies(h)).toEqual([]);
  });
});

describe("Prüfung beim Start: fehlende Plan-Kommentare nachholen", () => {
  it("holt je Aufgabe einmal nach, auch mit intakePollMs = 0; Aufgaben ohne Tracker-Bindung bleiben unberührt", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db"), intakePollMs: 0 };
    const h1 = await setup({ config });
    const project = await trackerProject(h1, { automation: "semi-auto" });
    h1.tracker.issues.push(issue(1), issue(2));
    await h1.quine.intake.pollOnce();
    const own = await h1.project({ name: "ohne-tracker", automation: "semi-auto" });
    const manual = (await h1.api<Task>("POST", "/api/tasks", { projectId: own.id, title: "Von Hand" })).json as Task;
    const tracked = await tasksOf(h1, project.id);
    expect(tracked).toHaveLength(2);
    const plans: string[] = [];
    for (const t of [...tracked, manual]) {
      await h1.planned(t.id);
      plans.push(await planId(h1, t.id));
    }
    await settle(h1);
    for (const p of plans) await forgetPlanComment(h1, p);
    await h1.quine.close();

    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1), issue(2));
    h2.quine.intake.start();
    await settle(h2);
    expect(lateComments(h2)).toHaveLength(2);
    expect(new Set(callsOf(h2, "comment").map((c) => c["externalId"])).size).toBe(2);
    expect(listCalls(h2).length).toBeGreaterThan(0);
    await h2.quine.intake.stop();
    h2.tracker.calls.length = 0;
    await h2.quine.intake.pollOnce();
    expect(lateComments(h2)).toHaveLength(0);
    expect((await h2.getTask(manual.id)).status).toBe("awaiting-approval");
  });
});

describe("Nicht anwendbares Label: Timeline und Ticket-Kommentar", () => {
  const notices = (h: Harness, taskId: string) => h.quine.intake.noticesOf(taskId);
  const noticeBodies = (h: Harness): string[] => bodies(h).filter((b) => b.includes("quine:label-notice"));

  it("erst nach mehr als einer Runde genau ein Ereignis und ein Kommentar, danach nicht wieder", async () => {
    const h = await setup();
    const task = await cancelledTask(h);
    setLabels(h, "quine:pause");
    h.tracker.calls.length = 0;
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await notices(h, task.id)).toEqual([]);
    expect(noticeBodies(h)).toEqual([]);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await notices(h, task.id)).toHaveLength(1);
    expect((await notices(h, task.id))[0]?.text).toContain("quine:pause");
    expect(noticeBodies(h)).toHaveLength(1);
    expect(noticeBodies(h)[0]).toContain("gilt nicht");
    for (let i = 0; i < 3; i++) await h.quine.intake.pollOnce();
    await settle(h);
    expect(await notices(h, task.id)).toHaveLength(1);
    expect(noticeBodies(h)).toHaveLength(1);
    const view = await h.api<{ notices?: { at: string; text: string }[] }>("GET", `/api/tasks/${task.id}`);
    expect(view.json?.notices).toHaveLength(1);
  });

  it("auch nach Neustart des Intake (aus intake.json) kein zweiter Kommentar", async () => {
    const dataDir = tempDir();
    const config = { dataDir, dbPath: join(dataDir, "quine.db") };
    const h1 = await setup({ config });
    const task = await cancelledTask(h1);
    setLabels(h1, "quine:pause");
    await h1.quine.intake.pollOnce();
    await h1.quine.intake.pollOnce();
    await settle(h1);
    expect(noticeBodies(h1)).toHaveLength(1);
    await h1.quine.close();

    const h2 = await setup({ config });
    h2.tracker.issues.push(issue(1, { labels: ["quine", "quine:pause"] }));
    for (let i = 0; i < 3; i++) await h2.quine.intake.pollOnce();
    await settle(h2);
    expect(noticeBodies(h2)).toEqual([]);
    expect(await notices(h2, task.id)).toHaveLength(1);
  });

  it("ein Grund, der nur eine Runde besteht (Label wird entfernt), erzeugt nichts", async () => {
    const h = await setup();
    const { task } = await awaiting(h, { automation: "semi-auto" });
    setLabels(h, FREIGEBEN);
    setEvents(h, [labelEvent(FREIGEBEN, "alice", -60_000)]); // vor dem Plan: wird entfernt
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await notices(h, task.id)).toEqual([]);
    expect(noticeBodies(h)).toEqual([]);
  });
});

// ---- Ticket-Annahme: requesters ----------------------------------------------------------------

/** Datenordner mit plugins.json, in dem der Fake-Tracker `requesters` hat. */
function withRequesters(requesters: unknown): { config: { dataDir: string } } {
  const dataDir = tempDir();
  writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ [TRACKER]: { requesters } }));
  return { config: { dataDir } };
}
const DENIED = "darf Quine keine Aufgaben geben.";
const deniedBodies = (h: Harness): string[] => bodies(h).filter((b) => b.includes(DENIED));
const intakeState = (h: Harness): { since: Record<string, string>; reported: string[] } => {
  try {
    return JSON.parse(readFileSync(join(h.dataDir, "intake.json"), "utf8"));
  } catch {
    return { since: {}, reported: [] }; // noch nichts gespeichert
  }
};
const sinceOf = (h: Harness, projectId: string): string | undefined => intakeState(h).since[projectId];
const reportedOf = (h: Harness): string[] => intakeState(h).reported;

describe("Ticket-Annahme: requesters", () => {
  it("leere Liste: wie bisher, keine Abfrage von Label-Ereignissen", async () => {
    const h = await setup(withRequesters([]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    expect(callsOf(h, "listLabelEvents")).toHaveLength(0);
    expect(errors(h)).toEqual([]);
  });

  describe("Teil-Tickets der Zerlegung (Merker des Servers)", () => {
    const auditActions = async (h: Harness) => (await h.quine.audit.list({}, { limit: 500 })).entries.filter((e) => e.action === "task.create");

    it("gemerktes Teil-Ticket: Aufgabe trotz Bot als Label-Setzer, kein Kommentar, Audit ok mit Akteur system", async () => {
      const h = await setup(withRequesters(["alice"]));
      const project = await trackerProject(h);
      vi.spyOn(h.quine.taskSplits, "classifyChild").mockResolvedValue({ kind: "own", parent: "acme/widgets#9" });
      h.tracker.issues.push(issue(1));
      setEvents(h, [labelEvent("quine", "quine-bot", -1000)]);
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project.id)).toHaveLength(1);
      expect(deniedBodies(h)).toEqual([]);
      expect(callsOf(h, "listLabelEvents")).toHaveLength(0);
      const [entry] = await auditActions(h);
      expect(entry).toMatchObject({ result: "ok", detail: "Teil-Ticket der Zerlegung acme/widgets#9", actor: { kind: "system" } });
    });

    it("Issue mit kopiertem Marker, aber ohne Merker (none): weiter abgewiesen", async () => {
      const h = await setup(withRequesters(["alice"]));
      const project = await trackerProject(h);
      h.tracker.issues.push({ ...issue(1), body: "x\n<!-- quine:split parent=acme/widgets#9 plan=p-1 index=1 -->" });
      setEvents(h, [labelEvent("quine", "mallory", -1000)]);
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project.id)).toHaveLength(0);
      expect(deniedBodies(h)).toHaveLength(1);
    });

    it("pending: nichts angelegt und kein Kommentar; nach dem Merken nimmt der nächste Durchlauf an", async () => {
      const h = await setup(withRequesters(["alice"]));
      const project = await trackerProject(h);
      const spy = vi.spyOn(h.quine.taskSplits, "classifyChild").mockResolvedValue({ kind: "pending" });
      h.tracker.issues.push(issue(1));
      setEvents(h, [labelEvent("quine", "quine-bot", -1000)]);
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project.id)).toHaveLength(0);
      expect(deniedBodies(h)).toEqual([]);
      expect(reportedOf(h)).toEqual([]);
      spy.mockResolvedValue({ kind: "own", parent: "acme/widgets#9" });
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project.id)).toHaveLength(1);
      expect(deniedBodies(h)).toEqual([]);
    });

    it("ohne requesters unverändert: Aufgabe, kein Audit-Eintrag für Teil-Ticket", async () => {
      const h = await setup(withRequesters([]));
      const project = await trackerProject(h);
      h.tracker.issues.push(issue(1));
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project.id)).toHaveLength(1);
      expect(await auditActions(h)).toEqual([]);
    });
  });

  it("berechtigter Login (auch in anderer Schreibweise): genau eine Aufgabe, auch über mehrere Durchläufe", async () => {
    const h = await setup(withRequesters(["Alice"]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    setEvents(h, [labelEvent("quine", "ALICE", -1000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    expect(deniedBodies(h)).toEqual([]);
    expect(callsOf(h, "listLabelEvents")).toHaveLength(1); // das zweite Mal ist die Aufgabe bekannt
  });

  it("fremder Login: keine Aufgabe, über drei Durchläufe ein Kommentar mit Markierung, Label bleibt; anderer Login: eigener Kommentar", async () => {
    const h = await setup(withRequesters(["alice"]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    setEvents(h, [labelEvent("quine", "mallory", -1000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(0);
    const denied = deniedBodies(h);
    expect(denied).toHaveLength(1);
    expect(denied[0]).toContain(`@mallory ${DENIED}`);
    expect(denied[0]).toContain(`<!-- quine:denied-intake task=${ID} -->`);
    expect(h.tracker.issues[0]?.labels).toContain("quine");
    expect(callsOf(h, "setStatus")).toHaveLength(0);
    expect(reportedOf(h)).toContain(`denied-intake:${ID}:mallory`);

    setEvents(h, [labelEvent("quine", "eve", -500)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(deniedBodies(h)).toHaveLength(2);
    expect(deniedBodies(h)[1]).toContain(`@eve ${DENIED}`);
  });

  it("später von Berechtigtem neu gesetzt: Aufgabe wird angelegt, kein weiterer Kommentar", async () => {
    const h = await setup(withRequesters(["alice"]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    setEvents(h, [labelEvent("quine", "mallory", -3000)]);
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(0);
    setEvents(h, [labelEvent("quine", "mallory", -3000), labelEvent("quine", "mallory", -2000, "removed"), labelEvent("quine", "alice", -1000)]);
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    expect(deniedBodies(h)).toHaveLength(1);
  });

  it("Ereignis noch nicht da: keine Aufgabe, since bleibt, Fehler nur einmal; danach Aufgabe und since rückt vor", async () => {
    const h = await setup(withRequesters(["alice"]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(0);
    expect(sinceOf(h, project.id)).toBeUndefined();
    expect(errors(h)).toHaveLength(1);
    expect(deniedBodies(h)).toEqual([]);
    setEvents(h, [labelEvent("quine", "alice", -1000)]);
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    expect(sinceOf(h, project.id)).toBeDefined();
  });

  it("ungültige Konfiguration: niemand darf, Fehler einmal, Kommentar für den Setzer", async () => {
    const h = await setup(withRequesters("alice"));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    setEvents(h, [labelEvent("quine", "alice", -1000)]);
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(0);
    expect(errors(h).filter((e) => String(e.message).includes("requesters"))).toHaveLength(1);
    expect(deniedBodies(h)).toHaveLength(1);
  });

  it("Tracker ohne listLabelEvents: mit gesetzter Liste niemand (ein Fehler), mit leerer Liste weiter Aufgabe", async () => {
    const h = await setup({ trackerWithoutLabelDecision: true, ...withRequesters(["alice"]) });
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(0);
    expect(errors(h).filter((e) => String(e.message).includes("listLabelEvents"))).toHaveLength(1);
    expect(callsOf(h, "comment")).toHaveLength(0);

    const h2 = await setup({ trackerWithoutLabelDecision: true, ...withRequesters([]) });
    const project2 = await trackerProject(h2);
    h2.tracker.issues.push(issue(1));
    await h2.quine.intake.pollOnce();
    expect(await tasksOf(h2, project2.id)).toHaveLength(1);
  });

  it("bereits angelegte Aufgabe bleibt unberührt, die Priorität wird weiter nachgezogen", async () => {
    const h = await setup(withRequesters(["alice"]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    setEvents(h, [labelEvent("quine", "alice", -1000)]);
    await h.quine.intake.pollOnce();
    const before = callsOf(h, "listLabelEvents").length;
    setEvents(h, [labelEvent("quine", "mallory", -500)]);
    h.tracker.issues[0]!.labels = ["quine", "quine-prio:0"];
    await h.quine.intake.pollOnce();
    const [task] = await tasksOf(h, project.id);
    expect(task?.priority).toBe(0);
    expect(callsOf(h, "listLabelEvents")).toHaveLength(before);
    expect(deniedBodies(h)).toEqual([]);
  });

  it("Kommentar-Fehler: kein Schlüssel, nächster Durchlauf wiederholt, am Ende ein Kommentar", async () => {
    const h = await setup(withRequesters(["alice"]));
    const project = await trackerProject(h);
    h.tracker.issues.push(issue(1));
    setEvents(h, [labelEvent("quine", "mallory", -1000)]);
    h.tracker.commentError = "kaputt";
    await h.quine.intake.pollOnce();
    expect(reportedOf(h).filter((k) => k.startsWith("denied-intake:"))).toEqual([]);
    expect(sinceOf(h, project.id)).toBeUndefined();
    const failedTries = deniedBodies(h).length; // der Fake zeichnet auch den fehlgeschlagenen Versuch auf
    h.tracker.commentError = undefined;
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(deniedBodies(h)).toHaveLength(failedTries + 1);
    expect(reportedOf(h)).toContain(`denied-intake:${ID}:mallory`);
  });

  it("parseRequesters und latestAddedBy", () => {
    expect(parseRequesters(undefined)).toEqual([]);
    expect(parseRequesters(["Alice"])).toEqual(["alice"]);
    expect(parseRequesters("alice")).toBeUndefined();
    const ev = (actor: string, offset: number, action: "added" | "removed" = "added") => ({ label: "quine", actor, action, at: at(offset) });
    expect(latestAddedBy([], "quine")).toBeUndefined();
    expect(latestAddedBy([ev("a", -3000), ev("b", -1000)], "quine")?.actor).toBe("b");
    expect(latestAddedBy([ev("b", -1000), ev("a", -3000)], "quine")?.actor).toBe("b");
    expect(latestAddedBy([ev("a", -3000), ev("a", -1000, "removed")], "quine")).toBeUndefined();
    expect(latestAddedBy([{ ...ev("x", -1000), label: "anderes" }], "quine")).toBeUndefined();
    const same = at(-1000);
    expect(latestAddedBy([{ label: "quine", actor: "a", action: "added", at: same }, { label: "quine", actor: "b", action: "added", at: same }], "quine")?.actor).toBe("b");
  });
});

// ---- Neuannahme: Label nach dem Ende der Aufgabe neu gesetzt ----------------------------------------

const reintakeComments = (h: Harness): string[] => bodies(h).filter((b) => b.includes("<!-- quine:reintake"));
type PrivIntakeOnStatus = { intake: { onStatus(id: string, status: string): Promise<void> } };

/** Aufgabe zu Issue 1, beendet mit `status`; `updatedAt` des Endes ist jetzt. */
async function endedTask(h: Harness, status: Task["status"], over: Record<string, unknown> = {}): Promise<{ project: Project; task: Task }> {
  const project = await trackerProject(h, over);
  h.tracker.issues.push(issue(1));
  setEvents(h, [labelEvent("quine", "alice", -10_000)]); // erstes Setzen des Labels (für requesters)
  await h.quine.intake.pollOnce();
  const [task] = await tasksOf(h, project.id);
  if (!task) throw new Error("keine Aufgabe");
  await h.quine.storage.tasks.update(task.id, { status, updatedAt: new Date().toISOString() });
  await settle(h);
  return { project, task: await h.getTask(task.id) };
}
/** Das Label wurde nach dem Ende neu gesetzt: Ereignis und Issue-Änderung liegen nach dem Ende. */
const relabelled = (h: Harness, actor = "alice", offsetMs = 1000): void => {
  setEvents(h, [labelEvent("quine", actor, offsetMs)]);
  const i = h.tracker.issues[0];
  if (i) i.updatedAt = at(offsetMs + 1000);
};

describe("Neuannahme: intakeLabel nach dem Ende neu gesetzt", () => {
  for (const status of ["failed", "cancelled"] as const) {
    it(`${status}: neue Aufgabe mit gleicher externalId, alte bleibt, ein Kommentar mit Verweis, keine dritte`, async () => {
      const h = await setup();
      const { project, task } = await endedTask(h, status);
      h.tracker.issues[0]!.title = "Neuer Titel";
      relabelled(h);
      await h.quine.intake.pollOnce();
      await settle(h);
      await h.quine.intake.pollOnce();
      await h.quine.intake.pollOnce();
      await settle(h);
      const tasks = await tasksOf(h, project.id);
      expect(tasks).toHaveLength(2);
      const fresh = tasks.find((t) => t.id !== task.id);
      expect(fresh?.source).toMatchObject({ kind: "tracker", externalId: ID, url: task.source.url });
      expect(fresh?.title).toBe("Neuer Titel");
      expect((await h.getTask(task.id)).status).toBe(status);
      const comments = reintakeComments(h);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain(`/tasks/${task.id}`);
      expect(comments[0]).toContain(`/tasks/${fresh?.id}`);
      expect(errors(h)).toEqual([]);
    });
  }

  it("Label stand schon vor dem Ende: keine neue Aufgabe, kein Kommentar; Merker verhindert wiederholte Abfragen", async () => {
    const h = await setup();
    const { project } = await endedTask(h, "cancelled");
    setEvents(h, [labelEvent("quine", "alice", -5000)]);
    h.tracker.issues[0]!.updatedAt = at(2000); // geändert (z. B. Status-Label), aber kein Label-Ereignis danach
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    expect(reintakeComments(h)).toEqual([]);
    expect(callsOf(h, "listLabelEvents")).toHaveLength(1);
    h.tracker.issues[0]!.updatedAt = at(3000); // neue Änderung: eine weitere Abfrage
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "listLabelEvents")).toHaveLength(2);
  });

  it("Issue unverändert seit dem Ende: keine Abfrage; done und laufende Aufgaben werden nie neu angelegt", async () => {
    const h = await setup();
    const { project } = await endedTask(h, "cancelled");
    h.tracker.issues[0]!.updatedAt = "2020-01-01T00:00:00.000Z";
    await h.quine.intake.pollOnce();
    expect(callsOf(h, "listLabelEvents")).toHaveLength(0);
    expect(await tasksOf(h, project.id)).toHaveLength(1);

    for (const status of ["done", "planning"] as const) {
      const g = await setup();
      const e = await endedTask(g, status);
      relabelled(g);
      await g.quine.intake.pollOnce();
      expect(await tasksOf(g, e.project.id)).toHaveLength(1);
      expect(reintakeComments(g)).toEqual([]);
    }
  });

  it("Fehler von listLabelEvents: kein Merker, die nächste Runde versucht es erneut", async () => {
    const h = await setup();
    const { project } = await endedTask(h, "failed");
    relabelled(h);
    h.tracker.listLabelEventsError = "kaputt";
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    h.tracker.listLabelEventsError = undefined;
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(2);
  });

  it("Tracker ohne listLabelEvents: nichts", async () => {
    const h = await setup({ trackerWithoutLabelDecision: true });
    const { project } = await endedTask(h, "cancelled");
    h.tracker.issues[0]!.updatedAt = at(2000);
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
  });

  it("requesters: Berechtigter (andere Schreibweise) → Aufgabe; Fremder → ein Kommentar je Login und Ereignis, später Berechtigter → Aufgabe", async () => {
    const h = await setup(withRequesters(["Alice"]));
    const { project } = await endedTask(h, "cancelled");
    relabelled(h, "mallory");
    for (let i = 0; i < 3; i++) await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(1);
    expect(deniedBodies(h)).toHaveLength(1);
    expect(deniedBodies(h)[0]).toContain("@mallory");
    expect(h.tracker.issues[0]?.labels).toContain("quine");
    expect(reintakeComments(h)).toEqual([]);

    relabelled(h, "ALICE", 3000);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect(await tasksOf(h, project.id)).toHaveLength(2);
    expect(deniedBodies(h)).toHaveLength(1);
    expect(reintakeComments(h)).toHaveLength(1);
  });

  it("requesters: leere Liste braucht keinen Setzer", async () => {
    const h = await setup(withRequesters([]));
    const { project } = await endedTask(h, "failed");
    relabelled(h, "");
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project.id)).toHaveLength(2);
  });

  it("Rückmeldungen der alten Aufgabe überschreiben das Status-Label der neuen nicht; Status-Abgleich und Neustart-Label wirken auf die jüngste", async () => {
    const h = await setup();
    const { project, task } = await endedTask(h, "cancelled");
    relabelled(h);
    await h.quine.intake.pollOnce();
    await settle(h);
    const [, fresh] = [task, (await tasksOf(h, project.id)).find((t) => t.id !== task.id)!];
    const before = callsOf(h, "setStatus").length;
    await (h.quine as unknown as PrivIntakeOnStatus).intake.onStatus(task.id, "cancelled");
    await settle(h);
    expect(callsOf(h, "setStatus")).toHaveLength(before);
    expect(restartHints(h).filter((b) => b.includes(task.id)).length).toBeLessThanOrEqual(1);

    // quine:neustart trifft die neue Aufgabe (sie ist nicht failed/cancelled): Label wird nur entfernt, die alte bleibt unberührt.
    h.tracker.issues[0]!.labels = ["quine", NEUSTART];
    setEvents(h, [labelEvent("quine", "alice", 1000), labelEvent(NEUSTART, "alice", 1500)]);
    h.tracker.issues[0]!.updatedAt = at(3000);
    await h.quine.intake.pollOnce();
    await settle(h);
    expect((await h.getTask(task.id)).status).toBe("cancelled");
    expect((await tasksOf(h, project.id))).toHaveLength(2);
    expect(fresh.id).not.toBe(task.id);
  });

  it("ticket-decision: latestAddedAfter", () => {
    const base = Date.now();
    const ev = (actor: string, offset: number, action: "added" | "removed" = "added") => ({ label: "quine", actor, action, at: new Date(base + offset).toISOString() });
    const end = new Date(base).toISOString();
    expect(latestAddedAfter([], "quine", end)).toBeUndefined();
    expect(latestAddedAfter([ev("a", -1000)], "quine", end)).toBeUndefined();
    expect(latestAddedAfter([ev("a", 0)], "quine", end)).toBeUndefined(); // strikt danach
    expect(latestAddedAfter([ev("a", 1000), ev("b", 2000)], "quine", end)?.actor).toBe("b");
    expect(latestAddedAfter([ev("a", 1000), ev("a", 2000, "removed")], "quine", end)).toBeUndefined();
    expect(latestAddedAfter([{ ...ev("x", 1000), label: "anderes" }], "quine", end)).toBeUndefined();
  });

  it("latestTaskFor und mapBlockers nehmen die jüngste Aufgabe", () => {
    const mk = (id: string, createdAt: string, externalId = "x#1") => ({ id, createdAt, source: { kind: "tracker" as const, externalId } });
    const tasks = [mk("b", "2026-12-02T00:00:00.000Z"), mk("a", "2026-12-01T00:00:00.000Z"), mk("c", "2026-12-02T00:00:00.000Z", "x#2")];
    expect(latestTaskFor(tasks, "x#1")?.id).toBe("b");
    expect(latestTaskFor([mk("a", "2026-12-01T00:00:00.000Z"), mk("b", "2026-12-01T00:00:00.000Z")], "x#1")?.id).toBe("b");
    expect(latestTaskFor(tasks, "x#9")).toBeUndefined();
    const self = { ...mk("s", "2026-12-03T00:00:00.000Z", "x#3") } as unknown as Task;
    const mapped = mapBlockers(self, [{ externalId: "x#1", closed: false }], [mk("a", "2026-12-01T00:00:00.000Z"), mk("b", "2026-12-02T00:00:00.000Z")] as unknown as Task[]);
    expect(mapped.deps).toEqual(["b"]);
  });
});

describe("Kennzahl „übersehen“: Aufruf von noteTicket", () => {
  it("nur für neu angelegte Tickets, nicht bei erneuter Abfrage", async () => {
    const h = await setup();
    const spy = vi.spyOn(h.quine.reviewStats, "noteTicket");
    const p = await trackerProject(h);
    h.tracker.issues.push(issue(7, { title: "Fix: Login (PR #12)", labels: ["quine", "bug"] }));
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(p.id, { ref: "acme/widgets#7", title: "Fix: Login (PR #12)", body: "Text 7", labels: ["quine", "bug"] }, REPO);
  });
});
