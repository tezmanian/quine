import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Project, Task } from "@quine/plugin-sdk";
import { MAX_ISSUE_BODY, TRUNCATED_NOTE, taskFromIssue, trackerProjectFromRepoUrl } from "../src/intake.js";
import { pullRequestTitle } from "../src/pull-requests.js";
import { ofType, pushResult, setup, sleep, tempDir, type FakeIssue, type Harness } from "./helpers.js";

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
    expect((listCalls(h2)[0]?.["query"] as { since?: string }).since).toBe("2026-12-07T10:06:00.000Z");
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
    h.quine.intake.start();
    await sleep(120);
    await h.quine.intake.stop();
    const count = listCalls(h).length;
    expect(count).toBeGreaterThanOrEqual(2);
    await sleep(80);
    expect(listCalls(h)).toHaveLength(count);

    const off = await setup({ config: { intakePollMs: 0 } });
    await trackerProject(off);
    off.quine.intake.start();
    await sleep(80);
    expect(listCalls(off)).toEqual([]);
    expect(off.quine.config.intakePollMs).toBe(0);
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
