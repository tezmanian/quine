import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Project, Task } from "@quine/plugin-sdk";
import { parseAnswersFile } from "../src/clarifications.js";
import { setup, tempDir, type FakeIssue, type Harness } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const TRACKER = "@quine/plugin-tracker-fake";

const issue = (n: number): FakeIssue => ({
  project: "acme/widgets",
  externalId: `acme/widgets#${n}`,
  url: `https://example.test/acme/widgets/issues/${n}`,
  title: `Titel ${n}`,
  body: `Text ${n}`,
  labels: ["quine"],
  updatedAt: "2026-12-01T10:00:00.000Z",
});

const q = (number: number, over: Record<string, unknown> = {}) => ({ number, text: `Frage ${number}?`, options: [], assumption: `Annahme ${number}`, requiresHuman: false, ...over });
const ans = (number: number, confidence: unknown, over: Record<string, unknown> = {}) => ({ number, answer: `Antwort ${number}`, reason: "weil", sources: ["SPEC.md"], confidence, ...over });

interface Env {
  h: Harness;
  clock: { ms: number };
  project: Project;
}

/** Server mit Fake-Tracker (alice requester, bob approver), Modus auto und `agents` aktiven Beantwortern (0 = keiner). */
async function env(agents = 1, settings: Record<string, unknown> = {}): Promise<Env> {
  const dataDir = tempDir();
  writeFileSync(join(dataDir, "plugins.json"), JSON.stringify({ [TRACKER]: { requesters: ["alice"], approvers: ["bob"] } }));
  const clock = { ms: Date.parse("2026-12-10T10:00:00.000Z") };
  const h = await setup({ config: { dataDir }, now: () => new Date(clock.ms) });
  const project = await h.project({ repoUrl: "https://example.test/acme/widgets", trackerPlugin: TRACKER });
  await h.api("PATCH", `/api/projects/${project.id}/settings`, { "planning.qa.mode": "auto", ...settings });
  if (agents === 1) await h.api("PUT", "/api/agent-defaults", { defaults: { answerer: { enabled: true, model: "haiku", effort: "low" } } });
  if (agents > 1) {
    const list = [{ id: "planner", role: "planner" }, { id: "implementer", role: "implementer" }, { id: "reviewer", role: "reviewer" }];
    for (let i = 1; i <= agents; i++) list.push({ id: `ans-${i}`, role: "answerer", enabled: true, focus: `Schwerpunkt ${i}` } as never);
    const r = await h.api("PUT", `/api/projects/${project.id}/agents`, { agents: list });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
  }
  return { h, clock, project };
}

const statusOf = async (h: Harness, id: string): Promise<string> => (await h.getTask(id)).status;
const comments = (h: Harness): string[] => h.tracker.calls.filter((c) => c["method"] === "comment").map((c) => String(c["body"]));
const comment = (h: Harness, c: { id: string; author: string; body: string; at: number }): void => {
  ((h.tracker.comments ??= {})["acme/widgets#1"] ??= []).push({ id: c.id, author: c.author, body: c.body, createdAt: new Date(c.at).toISOString() });
};
const settle = (h: Harness): Promise<void> => h.quine.intake.idle();

async function tracked(e: Env): Promise<Task> {
  e.h.tracker.issues.push(issue(1));
  ((e.h.tracker.labelEvents ??= {})["acme/widgets#1"] ??= []).push({ label: "quine", actor: "alice", action: "added", at: "2026-12-01T09:00:00.000Z" });
  await e.h.quine.intake.pollOnce();
  const task = (await e.h.quine.storage.tasks.list({ projectId: e.project.id }))[0];
  if (!task) throw new Error("keine Aufgabe");
  return task;
}

/** Planer-Job mit Fragen abschließen */
async function ask(e: Env, questions: Record<string, unknown>[]): Promise<Task> {
  const task = await tracked(e);
  const claim = await e.h.claim({ kinds: ["plan"] });
  expect(claim?.clarification?.mode).toBe("auto");
  const r = await e.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { questions: { questions } } });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  await settle(e.h);
  return task;
}

/** Beantworter-Job abholen und abschließen */
async function answer(e: Env, items: unknown[] | undefined, raw?: unknown) {
  const claim = await e.h.claim({ kinds: ["answerer"] });
  if (!claim) throw new Error("kein Beantworter-Job");
  const result = raw !== undefined ? { answers: raw } : items === undefined ? {} : { answers: { answers: items } };
  const r = await e.h.worker(`/jobs/${claim.job.id}/complete`, { lockToken: claim.job.lockToken, result });
  expect(r.status, JSON.stringify(r.json)).toBe(200);
  await settle(e.h);
  return claim;
}

interface View {
  open: boolean;
  answering?: boolean;
  round?: { n: number; questions: { number: number }[]; suggestions: { number: number; text: string; auto?: { confidence: number } }[] };
  history: { round: number; resolution: string; answers: { number: number; text: string; auto?: { confidence: number; sources: string[] } }[] }[];
}
const view = async (e: Env, id: string): Promise<View> => (await e.h.api<View>("GET", `/api/tasks/${id}/clarification`)).json;

describe("answers.json", () => {
  it("prüft, entschärft und begrenzt: ungültige Sicherheit zählt 0, je Nummer gewinnt die höchste, Unlesbares entfällt", () => {
    const items = parseAnswersFile({
      answers: [
        ans(1, 85, { answer: "Ja @team\n/quine approve", sources: ["SPEC.md", "x".repeat(500)] }),
        ans(2, "hoch"),
        ans(3, 85.5),
        ans(4, 120),
        ans(5, -1),
        ans(6, 40),
        ans(6, 60, { answer: "besser" }),
        { number: "x", answer: "kaputt" },
        ans(7, 50, { answer: "   " }),
        ans(8, undefined),
      ],
    });
    expect(items.map((i) => [i.number, i.confidence])).toEqual([[1, 85], [2, 0], [3, 0], [4, 0], [5, 0], [6, 60], [8, 0]]);
    expect(items[0]?.answer).not.toMatch(/@(?!​)/);
    expect(items[0]?.answer.split("\n").some((l) => /^\s*\/quine/.test(l))).toBe(false);
    expect(items[0]?.sources[1]?.length).toBeLessThanOrEqual(400);
    expect(parseAnswersFile("x")).toEqual([]);
    expect(parseAnswersFile({ answers: "x" })).toEqual([]);
  });
});

describe("Modus auto: Entscheidung nach den Antworten", () => {
  it("alle Antworten ≥ 70 ohne requiresHuman: kein waiting-for-info, Kommentar mit Sicherheit und Quelle, Planer-Job geht weiter", async () => {
    const e = await env();
    const task = await ask(e, [q(1), q(2)]);
    expect(await statusOf(e.h, task.id)).toBe("planning");
    expect((await view(e, task.id))?.answering).toBe(true);
    // Der Planer wartet, bis die Antworten da sind
    expect(await e.h.claim({ kinds: ["plan"] })).toBeUndefined();
    const claim = await e.h.claim({ kinds: ["answerer"] });
    expect(claim?.answerer).toMatchObject({ round: 1, agent: 1, agents: 1 });
    expect(claim?.answerer?.questions.map((x) => x.number)).toEqual([1, 2]);
    expect(claim?.run.phase).toBe("review");
    expect(claim?.agentOptions).toMatchObject({ agentId: "answerer", role: "answerer", model: "haiku", effort: "low" });
    expect(claim?.agentOptions.hash).toMatch(/^[0-9a-f]{16}$/);
    const r = await e.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { answers: { answers: [ans(1, 85, { sources: ["SPEC.md", "docs/decisions/0034.md"] }), ans(2, 70)] } } });
    expect(r.status).toBe(200);
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("planning");
    const sent = comments(e.h).filter((b) => b.includes("quine:question-auto task="));
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Sicherheit 85");
    expect(sent[0]).toContain("SPEC.md, docs/decisions/0034.md");
    expect(sent[0]).toContain("Beantwortet durch Quine");
    expect(comments(e.h).some((b) => b.includes("quine:question task="))).toBe(false);
    const next = await e.h.claim({ kinds: ["plan"] });
    expect(next?.clarification).toMatchObject({ mode: "auto", round: 1 });
    expect(next?.clarification?.history[0]).toMatchObject({ resolution: "answers", answers: [{ number: 1, text: "Antwort 1", auto: { confidence: 85, sources: ["SPEC.md", "docs/decisions/0034.md"] } }, { number: 2, auto: { confidence: 70 } }] });
  });

  it("eine Antwort < 70: nur diese Frage bleibt offen (waiting-for-info), Kommentar zeigt Antwort und Vorschlag; Menschen antworten wie sonst", async () => {
    const e = await env();
    const task = await ask(e, [q(1), q(2)]);
    await answer(e, [ans(1, 90), ans(2, 69)]);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    expect(await e.h.claim({ kinds: ["plan", "answerer"] })).toBeUndefined(); // waiting-for-info vergibt keinen Job
    const body = comments(e.h).find((b) => b.includes("quine:question task="));
    expect(body).toContain("Automatisch beantwortet");
    expect(body).toContain("Vorschlag von Quine (zu unsicher)");
    expect(body).toContain("Sicherheit 69");
    const v = await view(e, task.id);
    expect(v.open).toBe(true);
    expect(v.round?.suggestions).toMatchObject([{ number: 2, auto: { confidence: 69 } }]);
    expect(v.history[0]?.answers).toMatchObject([{ number: 1, auto: { confidence: 90 } }]);
    // Der Mensch antwortet auf die offene Nummer
    const web = await e.h.api("POST", `/api/tasks/${task.id}/answers`, { answers: [{ number: 2, text: "Doch anders" }] });
    expect(web.status, JSON.stringify(web.json)).toBe(200);
    expect(await statusOf(e.h, task.id)).toBe("planning");
    const claim = await e.h.claim({ kinds: ["plan"] });
    expect(claim?.clarification?.history[0]?.answers.map((a) => a.number)).toEqual([1, 2]);
  });

  it("requiresHuman: Frage geht nicht an den Agenten; meldet der Agent requiresHuman, bleibt die Frage offen", async () => {
    const e = await env();
    const task = await ask(e, [q(1), q(2, { requiresHuman: true }), q(3)]);
    const claim = await answer(e, [ans(1, 95), ans(2, 99), ans(3, 95, { requiresHuman: true })]);
    expect(claim.answerer?.questions.map((x) => x.number)).toEqual([1, 3]);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    const v = await view(e, task.id);
    expect(v.history[0]?.answers.map((a) => a.number)).toEqual([1]);
  });

  it("nur Fragen für Menschen: wie ask, kein Beantworter-Job", async () => {
    const e = await env();
    const task = await ask(e, [q(1, { requiresHuman: true })]);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    expect(await e.h.claim({ kinds: ["answerer"] })).toBeUndefined();
  });

  it("Schwelle einstellbar: 0 nimmt jede Antwort, 100 nur die ganz sichere", async () => {
    const low = await env(1, { "planning.qa.autoThreshold": 0 });
    const t1 = await ask(low, [q(1)]);
    await answer(low, [ans(1, 0)]);
    expect(await statusOf(low.h, t1.id)).toBe("planning");
    expect((await view(low, t1.id)).history[0]?.resolution).toBe("answers");

    const high = await env(1, { "planning.qa.autoThreshold": 100 });
    const t2 = await ask(high, [q(1), q(2)]);
    await answer(high, [ans(1, 100), ans(2, 99)]);
    expect(await statusOf(high.h, t2.id)).toBe("waiting-for-info");
    expect((await view(high, t2.id)).history[0]?.answers.map((a) => a.number)).toEqual([1]);
    expect((await high.h.api("PATCH", `/api/projects/${high.project.id}/settings`, { "planning.qa.autoThreshold": 101 })).status).toBe(400);
  });

  it("ungültige oder fehlende Sicherheit zählt 0; fehlende Antwort und kaputte Datei fallen auf den Menschen", async () => {
    const e = await env();
    const task = await ask(e, [q(1), q(2), q(3)]);
    await answer(e, [ans(1, "sehr"), ans(2, 99.5)]);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    expect((await view(e, task.id)).history[0]?.answers).toEqual([]);

    const e2 = await env();
    const t2 = await ask(e2, [q(1)]);
    await answer(e2, undefined, "kaputt");
    expect(await statusOf(e2.h, t2.id)).toBe("waiting-for-info");
  });

  it("kein aktiver Beantworter: verhält sich wie ask, mit Hinweis im Ticket", async () => {
    const e = await env(0);
    const task = await ask(e, [q(1)]);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    expect(comments(e.h).find((b) => b.includes("quine:question task="))).toContain("kein Agent der Rolle answerer aktiv");
    expect(await e.h.claim({ kinds: ["answerer"] })).toBeUndefined();
  });

  it("Fehlschlag des Beantworter-Jobs (nach Wiederholungen): Rückfall auf den Menschen mit allen Fragen offen", async () => {
    const e = await env();
    const task = await ask(e, [q(1)]);
    const claim = await e.h.claim({ kinds: ["answerer"] });
    const r = await e.h.worker(`/jobs/${claim?.job.id}/fail`, { lockToken: claim?.job.lockToken, error: "Absturz", retry: false });
    expect(r.status).toBe(200);
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    expect(comments(e.h).find((b) => b.includes("quine:question task="))).toContain("fehlgeschlagen");
    expect((await view(e, task.id)).round?.questions).toHaveLength(1);
  });

  it("mehrere Beantworter: je Agent ein Job nacheinander, die höchste Sicherheit gewinnt", async () => {
    const e = await env(2);
    const task = await ask(e, [q(1)]);
    const first = await answer(e, [ans(1, 60, { answer: "klein" })]);
    expect(first.answerer).toMatchObject({ agent: 1, agents: 2 });
    expect(first.agentOptions.agentId).toBe("ans-1");
    expect(await statusOf(e.h, task.id)).toBe("planning"); // noch nicht alle fertig
    const second = await answer(e, [ans(1, 88, { answer: "groß" })]);
    expect(second.agentOptions.agentId).toBe("ans-2");
    expect(await statusOf(e.h, task.id)).toBe("planning");
    expect((await view(e, task.id)).history[0]?.answers).toMatchObject([{ number: 1, text: "groß", auto: { confidence: 88 } }]);
  });

  it("mehrere Beantworter: widersprechen sich die Antwortoptionen oder melden sie einen Widerspruch, geht die Frage an den Menschen", async () => {
    const e = await env(2);
    const task = await ask(e, [q(1, { options: ["SQLite", "Postgres"] })]);
    await answer(e, [ans(1, 90, { answer: "SQLite" })]);
    await answer(e, [ans(1, 95, { answer: "Postgres" })]);
    expect(await statusOf(e.h, task.id)).toBe("waiting-for-info");
    expect((await view(e, task.id)).round?.suggestions).toMatchObject([{ number: 1, text: "Postgres" }]);

    const e2 = await env();
    const t2 = await ask(e2, [q(1)]);
    await answer(e2, [ans(1, 95, { contradiction: true })]);
    expect(await statusOf(e2.h, t2.id)).toBe("waiting-for-info");
  });

  it("maxRounds gilt auch im Modus auto: danach fragt der Planer nicht mehr", async () => {
    const e = await env(1, { "planning.qa.maxRounds": 1 });
    await ask(e, [q(1)]);
    await answer(e, [ans(1, 90)]);
    const claim = await e.h.claim({ kinds: ["plan"] });
    expect(claim?.clarification).toMatchObject({ round: 1, maxRounds: 1, canAsk: false });
    const r = await e.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { questions: { questions: [q(1)] } } });
    expect(r.status).toBe(400);
  });

  it("Abbruch der Aufgabe schließt die laufende Beantwortung; ein spätes Ergebnis ändert nichts", async () => {
    const e = await env();
    const task = await ask(e, [q(1)]);
    const claim = await e.h.claim({ kinds: ["answerer"] });
    expect((await e.h.api("POST", `/api/tasks/${task.id}/cancel`)).status).toBe(200);
    await settle(e.h);
    const r = await e.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { answers: { answers: [ans(1, 99)] } } });
    expect([200, 409]).toContain(r.status);
    expect(await statusOf(e.h, task.id)).toBe("cancelled");
  });
});

describe("Modus auto: Widerspruch im Ticket", () => {
  /** Auto-beantwortete Runde, Plan erzeugt (awaiting-approval) */
  async function planned(e: Env): Promise<{ task: Task; planId: string }> {
    const task = await ask(e, [q(1), q(2)]);
    await answer(e, [ans(1, 90), ans(2, 90)]);
    const claim = await e.h.claim({ kinds: ["plan"] });
    const r = await e.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "Plan A" } } });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("awaiting-approval");
    const planId = (await e.h.quine.storage.plans.list({ taskId: task.id })).at(-1)?.id as string;
    return { task, planId };
  }

  it("berechtigter Widerspruch `2: nein, …` ändert die Antwort und löst vor der Freigabe replan aus; der Plan wird verworfen", async () => {
    const e = await env();
    const { task, planId } = await planned(e);
    comment(e.h, { id: "c1", author: "alice", body: "2: nein, doch MySQL", at: e.clock.ms + 1000 });
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("planning");
    expect((await e.h.quine.storage.plans.get(planId))?.approval).toMatchObject({ decision: "rejected" });
    expect(comments(e.h).some((b) => b.includes("quine:question-objection task="))).toBe(true);
    const claim = await e.h.claim({ kinds: ["plan"] });
    expect(claim?.clarification?.history[0]?.answers).toMatchObject([{ number: 1, auto: { confidence: 90 } }, { number: 2, text: "nein, doch MySQL" }]);
    expect(claim?.clarification?.history[0]?.answers[1]).not.toHaveProperty("auto");
    // Ein zweiter Durchlauf mit demselben Kommentar löst nichts mehr aus
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("planning");
  });

  it("Widerspruch während der Planung ohne Plan: fließt in den nächsten Verlauf, kein replan nötig", async () => {
    const e = await env();
    const task = await ask(e, [q(1)]);
    await answer(e, [ans(1, 90)]);
    comment(e.h, { id: "c1", author: "bob", body: "1: nein, anders", at: e.clock.ms + 1000 });
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("planning");
    const claim = await e.h.claim({ kinds: ["plan"] });
    expect(claim?.clarification?.history[0]?.answers).toMatchObject([{ number: 1, text: "nein, anders" }]);
    // Der Job hat den Widerspruch gesehen: nach dem Plan keine Neuplanung
    const r = await e.h.worker(`/jobs/${claim?.job.id}/complete`, { lockToken: claim?.job.lockToken, result: { plan: { summary: "Plan" } } });
    expect(r.status).toBe(200);
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("awaiting-approval");
  });

  it("nach der Freigabe passiert nichts außer einem Hinweis", async () => {
    const e = await env();
    const { task, planId } = await planned(e);
    expect((await e.h.api("POST", `/api/plans/${planId}/approve`)).status).toBe(200);
    await settle(e.h);
    const before = await statusOf(e.h, task.id);
    comment(e.h, { id: "c1", author: "alice", body: "2: nein, doch MySQL", at: e.clock.ms + 1000 });
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe(before);
    expect(before).not.toBe("planning");
    expect(comments(e.h).filter((b) => b.includes("quine:question-objection-late task="))).toHaveLength(1);
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(comments(e.h).filter((b) => b.includes("quine:question-objection-late task="))).toHaveLength(1);
  });

  it("nicht berechtigte, Bot- und Quine-Kommentare lösen nichts aus", async () => {
    const e = await env();
    const { task } = await planned(e);
    comment(e.h, { id: "c1", author: "mallory", body: "2: nein", at: e.clock.ms + 1000 });
    comment(e.h, { id: "c2", author: "alice[bot]", body: "2: nein", at: e.clock.ms + 2000 });
    comment(e.h, { id: "c3", author: "alice", body: "2: nein\n\n<!-- quine:question-auto task=x -->", at: e.clock.ms + 3000 });
    comment(e.h, { id: "c4", author: "alice", body: "Sieht gut aus, kein Widerspruch", at: e.clock.ms + 4000 });
    comment(e.h, { id: "c5", author: "alice", body: "9: unbekannte Nummer", at: e.clock.ms + 5000 });
    await e.h.quine.intake.pollOnce();
    await settle(e.h);
    expect(await statusOf(e.h, task.id)).toBe("awaiting-approval");
    const v = await view(e, task.id);
    expect(v.history[0]?.answers.map((a) => a.text)).toEqual(["Antwort 1", "Antwort 2"]);
  });
});

describe("Modus auto: Export und Import", () => {
  it("auto-Runden (Zustand, Sicherheit, Quellen, Begründung) überstehen den Rundlauf; ältere Einträge ohne die Felder bleiben lesbar", async () => {
    const e = await env();
    const task = await ask(e, [q(1), q(2)]);
    const mid = await e.h.quine.clarifications.exportState([task.id]);
    expect(mid[task.id]?.rounds[0]).toMatchObject({ state: "auto", auto: { agents: [{ id: "answerer", state: "pending" }] } });
    await answer(e, [ans(1, 90, { reason: "steht in der SPEC" }), ans(2, 40)]);
    const exported = await e.h.quine.clarifications.exportState([task.id]);
    const round = exported[task.id]?.rounds[0];
    expect(round).toMatchObject({ state: "open", answers: [{ number: 1, via: "auto", by: "quine:answerer", confidence: 90, sources: ["SPEC.md"], reason: "steht in der SPEC" }], suggestions: [{ number: 2, confidence: 40 }] });

    const { clarificationsExportSchema } = await import("../src/clarifications.js");
    expect(clarificationsExportSchema.parse(JSON.parse(JSON.stringify(exported[task.id])))).toEqual(exported[task.id]);
    const old = { resumeFrom: "planning", rounds: [{ n: 1, askedAt: "a", clockStart: "a", questions: [], answers: [{ number: 1, text: "x", by: "u", via: "web", at: "a" }], state: "answered" }] };
    expect(clarificationsExportSchema.parse(old).rounds[0]).toMatchObject({ suggestions: [], seen: [], unverified: 0 });

    const e2 = await env();
    await e2.h.quine.clarifications.importState(exported);
    expect((await e2.h.quine.clarifications.exportState([task.id]))[task.id]).toEqual(exported[task.id]);
  });
});
