import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Project, Task } from "@quine/plugin-sdk";
import { setup, tempDir, type FakeIssue, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

// Ticket-Logins mit Konto: Rechte statt approvers/requesters (Entscheidung 0038, Baustein C)

const TRACKER = "@quine/plugin-tracker-fake";
const REPO = "https://example.test/acme/widgets";
const ID = "acme/widgets#1";
const FREIGEBEN = "quine:freigeben";
const ABLEHNEN = "quine:ablehnen";
const PAUSE = "quine:pause";
const NEUSTART = "quine:neustart";

const at = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString();
const ev = (label: string, actor: string, offsetMs: number, action: "added" | "removed" = "added") => ({ label, actor, action, at: at(offsetMs) });
const issue = (over: Partial<FakeIssue> = {}): FakeIssue => ({
  project: "acme/widgets",
  externalId: ID,
  url: "https://example.test/acme/widgets/issues/1",
  title: "Titel",
  body: "Text",
  labels: ["quine"],
  updatedAt: "2026-12-01T10:00:00.000Z",
  ...over,
});

/** Server mit auth-Plugin, Ticket-Bindung für den Fake-Tracker und Konten (Login = Name; gespeichert mit anderer Schreibweise). */
async function env(plugin: Record<string, unknown> = {}) {
  const dataDir = tempDir();
  writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ [TRACKER]: plugin }));
  const h = await setup({ config: { dataDir }, auth: { allowedUsers: ["ada"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" }, ticketIdentityProviders: { [TRACKER]: "github" } });
  const store = h.quine.storage.auth;
  if (!store) throw new Error("kein Auth-Speicher");
  let n = 0;
  const user = async (login: string, role: string, disabled = false): Promise<string> => {
    n++;
    await store.users.insert({ id: `u-${login}`, displayName: login, role: role as never, disabled, createdAt: new Date().toISOString() });
    await store.identities.insert({ id: `i-${login}`, provider: "github", subject: String(100 + n), userId: `u-${login}`, login: login[0]!.toUpperCase() + login.slice(1) });
    return `u-${login}`;
  };
  const maintainer = await user("mia", "maintainer");
  await user("bob", "member");
  await user("carol", "viewer");
  await user("dora", "maintainer", true);
  return { h, user, maintainer };
}

const tasksOf = (h: Harness, p: Project): Promise<Task[]> => h.quine.storage.tasks.list({ projectId: p.id });
const bodies = (h: Harness): string[] => h.tracker.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const setEvents = (h: Harness, events: ReturnType<typeof ev>[]): void => void ((h.tracker.labelEvents ??= {})[ID] = events);
const setComments = (h: Harness, comments: { id: string; author: string; body: string; createdAt: string }[]): void => void ((h.tracker.comments ??= {})[ID] = comments);
const labels = (h: Harness, ...l: string[]): void => void (h.tracker.issues[0] && (h.tracker.issues[0].labels = ["quine", ...l]));
const settle = (h: Harness): Promise<void> => h.quine.intake.idle();
const planOf = async (h: Harness, taskId: string) => (await h.quine.storage.plans.list({ taskId })).at(-1);

async function awaiting(h: Harness): Promise<{ project: Project; task: Task }> {
  const project = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
  h.tracker.issues.push(issue());
  setEvents(h, [ev("quine", "mia", -60_000)]); // Mit Konten braucht die Annahme den Setzer des Labels
  await h.quine.intake.pollOnce();
  const [task] = await tasksOf(h, project);
  if (!task) throw new Error("keine Aufgabe");
  await h.planned(task.id);
  await settle(h);
  return { project, task };
}

describe("Ticket-Logins mit Konto: Freigabe und Ablehnung", () => {
  it("Maintainer mit Konto darf freigeben, obwohl er nicht in approvers steht; by ist die Benutzer-ID, die Stufe Vorschlag startet", async () => {
    const { h, maintainer } = await env({ approvers: ["alice"] });
    const { task } = await awaiting(h);
    labels(h, FREIGEBEN);
    setEvents(h, [ev(FREIGEBEN, "MIA", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await planOf(h, task.id))?.approval).toMatchObject({ by: maintainer, decision: "approved" });
    expect((await h.quine.storage.tasks.get(task.id))?.status).not.toBe("awaiting-approval");
    expect(bodies(h).some((b) => b.includes("darf nicht freigeben"))).toBe(false);
  });

  it("Mitglied und Betrachter werden einmal je Ereignis abgewiesen, das Label wird entfernt", async () => {
    for (const login of ["bob", "carol"]) {
      const { h } = await env();
      h.tracker.applyStatusLabels = false;
      const { task } = await awaiting(h);
      labels(h, FREIGEBEN);
      setEvents(h, [ev(FREIGEBEN, login, 10_000)]);
      const from = h.tracker.calls.length;
      await h.quine.intake.pollOnce();
      await h.quine.intake.pollOnce();
      expect(bodies(h).filter((b) => b.includes(`@${login} darf nicht freigeben.`))).toHaveLength(1);
      expect((await planOf(h, task.id))?.approval).toBeUndefined();
      expect(h.tracker.calls.slice(from).filter((c) => c["method"] === "setStatus")).toHaveLength(2);
    }
  });

  it("gesperrter Benutzer darf nichts, auch wenn er in approvers steht", async () => {
    const { h } = await env({ approvers: ["dora"] });
    const { task } = await awaiting(h);
    labels(h, FREIGEBEN);
    setEvents(h, [ev(FREIGEBEN, "dora", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await planOf(h, task.id))?.approval).toBeUndefined();
    expect(bodies(h).filter((b) => b.includes("@dora darf nicht freigeben."))).toHaveLength(1);
  });

  it("Teil-Ticket der Zerlegung: Label-Setzer wird nicht geprüft; ohne Merker bleibt er abgewiesen", async () => {
    for (const own of [true, false]) {
      const { h } = await env();
      const project = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
      vi.spyOn(h.quine.taskSplits, "classifyChild").mockResolvedValue(own ? { kind: "own", parent: "acme/widgets#9" } : { kind: "none" });
      h.tracker.issues.push(issue());
      setEvents(h, [ev("quine", "carol", -60_000)]); // Betrachter: ohne Merker abgewiesen
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project)).toHaveLength(own ? 1 : 0);
    }
  });

  it("Konto geht vor approvers: Mitglied in der Liste darf nicht", async () => {
    const { h } = await env({ approvers: ["bob"] });
    const { task } = await awaiting(h);
    labels(h, FREIGEBEN);
    setEvents(h, [ev(FREIGEBEN, "bob", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await planOf(h, task.id))?.approval).toBeUndefined();
  });

  it("Projektrolle none verbietet dem Maintainer, Projektrolle maintainer erlaubt dem Mitglied", async () => {
    const a = await env();
    const { task, project } = await awaiting(a.h);
    await a.h.quine.projectRoles.set(project.id, a.maintainer, "none", { id: "x", name: "x" } as never);
    labels(a.h, FREIGEBEN);
    setEvents(a.h, [ev(FREIGEBEN, "mia", 10_000)]);
    await a.h.quine.intake.pollOnce();
    expect((await planOf(a.h, task.id))?.approval).toBeUndefined();

    const b = await env();
    const second = await awaiting(b.h);
    await b.h.quine.projectRoles.set(second.project.id, "u-bob", "maintainer", { id: "x", name: "x" } as never);
    labels(b.h, FREIGEBEN);
    setEvents(b.h, [ev(FREIGEBEN, "bob", 10_000)]);
    await b.h.quine.intake.pollOnce();
    expect((await planOf(b.h, second.task.id))?.approval).toMatchObject({ by: "u-bob" });
  });

  it("Ablehnung braucht ebenfalls plan.approve; mit Recht zählt der Grund aus dem Kommentar", async () => {
    const denied = await env();
    const d = await awaiting(denied.h);
    labels(denied.h, ABLEHNEN);
    setEvents(denied.h, [ev(ABLEHNEN, "bob", 10_000)]);
    setComments(denied.h, [{ id: "1", author: "bob", body: "zu teuer", createdAt: at(5000) }]);
    await denied.h.quine.intake.pollOnce();
    expect((await planOf(denied.h, d.task.id))?.approval).toBeUndefined();
    expect(bodies(denied.h).some((b) => b.includes("@bob darf nicht freigeben."))).toBe(true);

    const ok = await env();
    const o = await awaiting(ok.h);
    labels(ok.h, ABLEHNEN);
    setEvents(ok.h, [ev(ABLEHNEN, "mia", 10_000)]);
    setComments(ok.h, [{ id: "1", author: "mia", body: "zu teuer", createdAt: at(5000) }]);
    await ok.h.quine.intake.pollOnce();
    expect((await planOf(ok.h, o.task.id))?.approval).toMatchObject({ by: ok.maintainer, decision: "rejected" });
  });

  it("Login ohne Konto: approvers wie bisher, by = github:<login>", async () => {
    const { h } = await env({ approvers: ["Alice"] });
    const { task } = await awaiting(h);
    labels(h, FREIGEBEN);
    setEvents(h, [ev(FREIGEBEN, "mallory", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await planOf(h, task.id))?.approval).toBeUndefined();
    expect(bodies(h).filter((b) => b.includes("@mallory darf nicht freigeben."))).toHaveLength(1);
    labels(h, FREIGEBEN); // das Label wurde bei der Abweisung entfernt
    setEvents(h, [ev(FREIGEBEN, "mallory", 10_000), ev(FREIGEBEN, "ALICE", 20_000)]);
    await h.quine.intake.pollOnce();
    expect((await planOf(h, task.id))?.approval).toMatchObject({ by: "github:ALICE" });
  });
});

describe("Ticket-Logins mit Konto: Annahme", () => {
  const admit = async (h: Harness, login: string): Promise<{ project: Project; tasks: Task[] }> => {
    const project = await h.project({ repoUrl: REPO, trackerPlugin: TRACKER });
    h.tracker.issues.push(issue());
    setEvents(h, [ev("quine", login, -1000)]);
    await h.quine.intake.pollOnce();
    return { project, tasks: await tasksOf(h, project) };
  };

  it("Mitglied darf das Label setzen, auch wenn requesters ihn nicht nennt", async () => {
    const { h } = await env({ requesters: ["alice"] });
    expect((await admit(h, "BOB")).tasks).toHaveLength(1);
  });

  it("Betrachter und gesperrter Benutzer werden bei leerer Liste abgewiesen (ein Kommentar), spätere Berechtigte nehmen an", async () => {
    for (const login of ["carol", "dora"]) {
      const { h } = await env();
      const { project, tasks } = await admit(h, login);
      expect(tasks).toHaveLength(0);
      await h.quine.intake.pollOnce();
      await h.quine.intake.pollOnce();
      expect(bodies(h).filter((b) => b.includes(`@${login} darf Quine keine Aufgaben geben.`))).toHaveLength(1);
      setEvents(h, [ev("quine", login, -1000), ev("quine", "mia", 1000)]);
      await h.quine.intake.pollOnce();
      expect(await tasksOf(h, project)).toHaveLength(1);
    }
  });

  it("Login ohne Konto: leere Liste braucht keine Ereignisse; mit requesters zählt die Liste", async () => {
    const free = await env();
    expect((await admit(free.h, "fremd")).tasks).toHaveLength(1);
    const listed = await env({ requesters: ["alice"] });
    expect((await admit(listed.h, "fremd")).tasks).toHaveLength(0);
    setEvents(listed.h, [ev("quine", "Alice", -1000)]);
    await listed.h.quine.intake.pollOnce();
    expect(await tasksOf(listed.h, (await listed.h.quine.storage.projects.list())[0]!)).toHaveLength(1);
  });

  it("Neuannahme nach cancelled: Betrachter abgewiesen, Mitglied nimmt an", async () => {
    const { h } = await env();
    const { project, tasks } = await admit(h, "bob");
    await h.quine.tasks.cancelTask(tasks[0]!.id, "test");
    await settle(h);
    const ended = (await h.quine.storage.tasks.get(tasks[0]!.id))!.updatedAt;
    h.tracker.issues[0]!.updatedAt = new Date(Date.parse(ended) + 5000).toISOString();
    setEvents(h, [ev("quine", "carol", 4000)].map((e) => ({ ...e, at: new Date(Date.parse(ended) + 2000).toISOString() })));
    await h.quine.intake.pollOnce();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project)).toHaveLength(1);
    expect(bodies(h).filter((b) => b.includes("@carol darf Quine keine Aufgaben geben."))).toHaveLength(1);
    setEvents(h, [{ ...ev("quine", "bob", 0), at: new Date(Date.parse(ended) + 3000).toISOString() }]);
    h.tracker.issues[0]!.updatedAt = new Date(Date.parse(ended) + 6000).toISOString();
    await h.quine.intake.pollOnce();
    expect(await tasksOf(h, project)).toHaveLength(2);
  });
});

describe("Ticket-Logins mit Konto: Pause und Neustart per Label", () => {
  it("Pause: Mitglied (task.manage) darf, Betrachter und Gesperrter nicht; ohne Konto approvers", async () => {
    const e = await env({ approvers: ["alice"] });
    const { task } = await awaiting(e.h);
    labels(e.h, PAUSE);
    setEvents(e.h, [ev(PAUSE, "carol", 10_000)]);
    await e.h.quine.intake.pollOnce();
    expect(e.h.quine.taskPauses.get(task.id)).toBeUndefined();
    setEvents(e.h, [ev(PAUSE, "dora", 11_000)]);
    await e.h.quine.intake.pollOnce();
    expect(e.h.quine.taskPauses.get(task.id)).toBeUndefined();
    expect(bodies(e.h).filter((b) => b.includes("darf nicht pausieren"))).toHaveLength(2);
    setEvents(e.h, [ev(PAUSE, "mallory", 12_000)]);
    await e.h.quine.intake.pollOnce();
    expect(e.h.quine.taskPauses.get(task.id)).toBeUndefined();
    setEvents(e.h, [ev(PAUSE, "bob", 13_000)]);
    await e.h.quine.intake.pollOnce();
    expect(e.h.quine.taskPauses.get(task.id)).toMatchObject({ via: "label" });

    const o = await env({ approvers: ["alice"] });
    const second = await awaiting(o.h);
    labels(o.h, PAUSE);
    setEvents(o.h, [ev(PAUSE, "alice", 10_000)]);
    await o.h.quine.intake.pollOnce();
    expect(o.h.quine.taskPauses.get(second.task.id)).toMatchObject({ via: "label" });
  });

  it("Neustart: Mitglied darf, Betrachter nicht (ein Kommentar), ohne Konto approvers", async () => {
    const e = await env({ approvers: ["alice"] });
    const { task } = await awaiting(e.h);
    await e.h.quine.tasks.cancelTask(task.id, "test");
    await settle(e.h);
    const ended = Date.parse((await e.h.quine.storage.tasks.get(task.id))!.updatedAt);
    const evAt = (label: string, actor: string, ms: number) => ({ label, actor, action: "added" as const, at: new Date(ended + ms).toISOString() });
    labels(e.h, NEUSTART);
    setEvents(e.h, [evAt(NEUSTART, "carol", 1000)]);
    await e.h.quine.intake.pollOnce();
    await e.h.quine.intake.pollOnce();
    expect(bodies(e.h).filter((b) => b.includes("@carol darf nicht neu starten."))).toHaveLength(1);
    expect((await e.h.quine.storage.tasks.get(task.id))?.status).toBe("cancelled");
    labels(e.h, NEUSTART);
    setEvents(e.h, [evAt(NEUSTART, "mallory", 2000)]);
    await e.h.quine.intake.pollOnce();
    expect((await e.h.quine.storage.tasks.get(task.id))?.status).toBe("cancelled");
    labels(e.h, NEUSTART);
    setEvents(e.h, [evAt(NEUSTART, "bob", 3000)]);
    await e.h.quine.intake.pollOnce();
    expect((await e.h.quine.storage.tasks.get(task.id))?.status).not.toBe("cancelled");
  });
});

describe("Audit-Log: Entscheidungen per Label im Ticket", () => {
  const entriesOf = async (h: Harness) => (await h.quine.audit.list({}, { limit: 500 })).entries;

  it("Annahme und Freigabe durch einen Maintainer mit Konto: Akteur ticket, Ergebnis ok, Ziel der Plan", async () => {
    const { h, maintainer } = await env();
    const { task, project } = await awaiting(h);
    labels(h, FREIGEBEN);
    setEvents(h, [ev(FREIGEBEN, "MIA", 10_000)]);
    await h.quine.intake.pollOnce();
    const plan = await planOf(h, task.id);
    const entries = await entriesOf(h);
    expect(entries.find((e) => e.action === "plan.approve")).toMatchObject({ actor: { kind: "ticket", id: maintainer, name: "MIA" }, projectId: project.id, target: { type: "plan", id: plan?.id }, result: "ok" });
    expect(entries.find((e) => e.action === "task.create")).toMatchObject({ actor: { kind: "ticket", id: maintainer }, result: "ok", target: { type: "issue", id: ID } });
  });

  it("abgewiesen: Betrachter bekommt einen Eintrag mit Ergebnis denied, der Plan bleibt offen", async () => {
    const { h } = await env();
    const { task } = await awaiting(h);
    labels(h, FREIGEBEN);
    setEvents(h, [ev(FREIGEBEN, "carol", 10_000)]);
    await h.quine.intake.pollOnce();
    expect((await planOf(h, task.id))?.approval).toBeUndefined();
    const denied = (await entriesOf(h)).filter((e) => e.action === "plan.approve");
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ actor: { kind: "ticket", id: "u-carol", name: "carol" }, result: "denied" });
  });
});
