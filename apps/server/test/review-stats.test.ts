import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { LearningEvents, type LearningMode } from "../src/learning-events.js";
import { silentLogger } from "../src/log.js";
import {
  MAX_REVIEWS_PER_PROJECT,
  ReviewStats,
  aggregateAgents,
  aggregateWeeks,
  fileInText,
  isFixTicket,
  isoWeek,
  mentionsPullRequest,
  DEFAULT_STATS_WEEKS,
  MAX_STATS_WEEKS,
  reviewStatsOverviewSchema,
  type RecordReviewInput,
  type StoredReviewStat,
} from "../src/review-stats.js";
import { asSession, setup } from "./helpers.js";
import { mcpSetup } from "./mcp-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const tmp = () => mkdtempSync(join(tmpdir(), "review-stats-"));
let clock = new Date("2026-12-10T10:00:00Z");
const DAY = 86_400_000;

function make(dir: string, mode: LearningMode = "suggest", log = silentLogger) {
  const events = new LearningEvents({ dataDir: dir, now: () => clock, log, mode: () => mode });
  const stats = new ReviewStats({ dataDir: dir, now: () => clock, log, learning: events });
  return { events, stats };
}
const review = (over: Partial<RecordReviewInput> = {}): RecordReviewInput => ({ runId: "r1", taskId: "t1", projectId: "p", pr: 12, commit: "a".repeat(40), important: 0, minor: 0, outcome: "none", ...over });
const missedEvents = async (e: LearningEvents) => (await e.list("p")).filter((x) => x.source === "review-missed");

describe("übersehene Fehler: rote CI", () => {
  it("rote CI am selben Kopf nach „keine Befunde“: genau ein Ereignis, auch nach zweiter Auswertung und Neustart", async () => {
    clock = new Date("2026-12-10T10:00:00Z");
    const dir = tmp();
    const { events, stats } = make(dir);
    await stats.recordReview(review());
    await stats.noteCiRed("t1", "a".repeat(40), ["build", "test (server)"]);
    await stats.noteCiRed("t1", "a".repeat(40), ["build"]);
    const list = await missedEvents(events);
    expect(list).toHaveLength(1);
    expect(list[0]?.ref).toEqual({ taskId: "t1", runId: "r1", pr: 12 });
    expect(list[0]?.text).toContain("test (server)");
    const again = make(dir); // Neustart: Zustand neu laden
    await again.stats.noteCiRed("t1", "a".repeat(40), ["build"]);
    expect(await missedEvents(again.events)).toHaveLength(1);
    expect((await again.stats.list("p"))[0]?.missed?.kind).toBe("ci");
  });

  it("rote CI am nächsten Kopf nach „keine Befunde“: ein Ereignis", async () => {
    const { events, stats } = make(tmp());
    await stats.recordReview(review());
    await stats.noteCiRed("t1", "b".repeat(40), ["lint"]);
    expect(await missedEvents(events)).toHaveLength(1);
  });

  it("mit wichtigen Befunden, ungültigem Review oder ohne Review: keines", async () => {
    const { events, stats } = make(tmp());
    await stats.recordReview(review({ important: 1, outcome: "fix" }));
    await stats.recordReview(review({ runId: "r2", taskId: "t2", invalid: true }));
    await stats.noteCiRed("t1", "a".repeat(40), ["x"]);
    await stats.noteCiRed("t2", "a".repeat(40), ["x"]);
    await stats.noteCiRed("t3", "a".repeat(40), ["x"]);
    expect(await missedEvents(events)).toHaveLength(0);
  });
});

describe("übersehene Fehler: Änderungswunsch", () => {
  it("Mensch nach „keine Befunde“: genau ein Ereignis; ohne Review keines", async () => {
    const { events, stats } = make(tmp());
    await stats.noteHumanChanges("t1", "Bitte anpassen");
    expect(await missedEvents(events)).toHaveLength(0);
    await stats.recordReview(review());
    await stats.noteHumanChanges("t1", "Bitte src/app/page.tsx anpassen");
    await stats.noteHumanChanges("t1", "Noch einmal");
    const list = await missedEvents(events);
    expect(list).toHaveLength(1);
    expect(list[0]?.text).toContain("src/app/page.tsx");
  });

  it("jüngstes Review mit Befunden: keines", async () => {
    const { events, stats } = make(tmp());
    await stats.recordReview(review());
    clock = new Date(clock.getTime() + 1000);
    await stats.recordReview(review({ runId: "r2", important: 2, outcome: "replan" }));
    await stats.noteHumanChanges("t1", "x");
    expect(await missedEvents(events)).toHaveLength(0);
  });
});

describe("übersehene Fehler: Fix-Ticket nach dem Merge", () => {
  const ticket = (over: Partial<{ ref: string; title: string; body: string; labels: string[] }> = {}) => ({ ref: "#99", title: "Fix: Login bricht ab", body: "Seit PR #12 kaputt", labels: [] as string[], ...over });

  it("Verweis innerhalb von 7 Tagen: ein Ereignis, danach keines mehr", async () => {
    clock = new Date("2026-12-10T10:00:00Z");
    const { events, stats } = make(tmp());
    await stats.recordReview(review());
    await stats.noteMerged("t1", 12);
    clock = new Date(clock.getTime() + 6 * DAY);
    await stats.noteTicket("p", ticket(), "https://example.com/o/r");
    await stats.noteTicket("p", ticket({ ref: "#100" }), "https://example.com/o/r");
    expect(await missedEvents(events)).toHaveLength(1);
  });

  it("PR-URL und Label bug zählen", async () => {
    const { events, stats } = make(tmp());
    clock = new Date("2026-12-10T10:00:00Z");
    await stats.recordReview(review());
    await stats.noteMerged("t1", 12);
    await stats.noteTicket("p", ticket({ title: "Absturz", body: "siehe https://example.com/o/r/pull/12", labels: ["Bug"] }), "https://example.com/o/r.git");
    expect(await missedEvents(events)).toHaveLength(1);
  });

  it("nach 7 Tagen, ohne Verweis, ähnliche Nummer oder kein Fix-Ticket: keines", async () => {
    clock = new Date("2026-12-10T10:00:00Z");
    const { events, stats } = make(tmp());
    await stats.recordReview(review());
    await stats.noteMerged("t1", 12);
    await stats.noteTicket("p", ticket({ body: "kaputt" }));
    await stats.noteTicket("p", ticket({ body: "Seit PR #123 kaputt" }));
    await stats.noteTicket("p", ticket({ body: "Seit PR #1234 und x#12 kaputt" }));
    await stats.noteTicket("p", ticket({ title: "Feature: neu", body: "baut auf #12 auf" }));
    clock = new Date(clock.getTime() + 8 * DAY);
    await stats.noteTicket("p", ticket());
    expect(await missedEvents(events)).toHaveLength(0);
  });

  it("Merge ohne Review oder mit Befunden: kein Fenster", async () => {
    const dir = tmp();
    const { stats } = make(dir);
    await stats.recordReview(review({ important: 1, outcome: "fix" }));
    await stats.noteMerged("t1", 12);
    await stats.noteMerged("t9", 13);
    expect(JSON.parse(readFileSync(join(dir, "review-stats.json"), "utf8") || "{}").windows ?? []).toEqual([]);
  });

  it("reine Funktionen", () => {
    expect(mentionsPullRequest("siehe #12.", 12)).toBe(true);
    expect(mentionsPullRequest("#123", 12)).toBe(false);
    expect(mentionsPullRequest("a#12", 12)).toBe(false);
    expect(mentionsPullRequest("https://h/o/r/pull/12/files", 12, "https://h/o/r")).toBe(true);
    expect(mentionsPullRequest("https://h/o/r/pull/123", 12, "https://h/o/r")).toBe(false);
    expect(isFixTicket("Bugfix: x", [])).toBe(true);
    expect(isFixTicket("Fixture neu", [])).toBe(false);
    expect(isFixTicket("x", ["fix"])).toBe(true);
    expect(fileInText("in src/a/b.ts kaputt")).toBe("src/a/b.ts");
    expect(fileInText("ohne Datei v1.2")).toBeUndefined();
  });
});

describe("Aggregation", () => {
  const at = (iso: string): string => new Date(iso).toISOString();
  const row = (over: Partial<StoredReviewStat>): StoredReviewStat => ({ runId: "r", taskId: "t", projectId: "p", commit: "c", at: at("2026-12-10T10:00:00Z"), important: 0, minor: 0, outcome: "none", ...over });

  it("ISO-Woche in UTC an den Grenzen", () => {
    expect(isoWeek(new Date("2026-12-27T23:59:59Z"))).toBe("2026-W52");
    expect(isoWeek(new Date("2026-12-28T00:00:00Z"))).toBe("2026-W53");
    expect(isoWeek(new Date("2027-01-03T23:59:59Z"))).toBe("2026-W53");
    expect(isoWeek(new Date("2027-01-04T00:00:00Z"))).toBe("2027-W01");
    expect(isoWeek(new Date("2024-12-30T00:00:00Z"))).toBe("2025-W01");
  });

  it("zählt je Woche Reviews, Befunde, übernommen, ignoriert und übersehen; leere Wochen bleiben", () => {
    const now = new Date("2026-12-10T10:00:00Z"); // W50
    const reviews = [
      row({ runId: "1", important: 2, minor: 1, outcome: "fix" }),
      row({ runId: "2", important: 1, outcome: "hint" }),
      row({ runId: "3", missed: { kind: "ci", at: "x", ref: "y" } }),
      row({ runId: "4", at: at("2026-11-30T23:00:00Z"), minor: 1, outcome: "hint" }), // W49 (UTC)
      row({ runId: "5", at: at("2026-01-01T00:00:00Z") }), // außerhalb
    ];
    const weeks = aggregateWeeks(reviews, now, 3);
    expect(weeks.map((w) => w.week)).toEqual(["2026-W48", "2026-W49", "2026-W50"]);
    expect(weeks[2]).toEqual({ week: "2026-W50", reviews: 3, findings: { important: 3, minor: 1 }, adopted: 1, ignored: 1, missed: 1 });
    expect(weeks[1]).toMatchObject({ reviews: 1, ignored: 1 });
    expect(weeks[0]?.reviews).toBe(0);
  });

  it("je Reviewer-Agent; hitRate fehlt ohne Nenner", () => {
    const now = new Date("2026-12-10T10:00:00Z");
    const reviews = [
      row({ runId: "1", agentId: "reviewer" }),
      row({ runId: "2", agentId: "reviewer", missed: { kind: "human", at: "x", ref: "y" } }),
      row({ runId: "3", agentId: "reviewer", important: 1, outcome: "replan" }),
      row({ runId: "4", agentId: "reviewer", invalid: true }),
      row({ runId: "5", agentId: "strict", important: 1, outcome: "fix" }),
      row({ runId: "6" }),
    ];
    const agents = aggregateAgents(reviews, now, 4, (id) => (id === "reviewer" ? "Reviewer" : id));
    const reviewer = agents.find((a) => a.agentId === "reviewer");
    expect(reviewer).toMatchObject({ name: "Reviewer", reviews: 4, adopted: 1, missed: 1, hitRate: 0.5 });
    expect(agents.find((a) => a.agentId === "strict")).not.toHaveProperty("hitRate");
    expect(agents.find((a) => a.agentId === "unbekannt")?.reviews).toBe(1);
    expect(reviewStatsOverviewSchema.parse({ projectId: "p", weeks: aggregateWeeks(reviews, now, 2), agents })).toBeTruthy();
  });

  it("Aufbewahrung: nach 90 Tagen und über 2000 je Projekt", async () => {
    clock = new Date("2026-12-10T10:00:00Z");
    const dir = tmp();
    const { stats } = make(dir);
    await stats.recordReview(review({ runId: "alt" }));
    clock = new Date(clock.getTime() + 91 * DAY);
    await stats.recordReview(review({ runId: "neu" }));
    expect((await stats.list("p")).map((r) => r.runId)).toEqual(["neu"]);
    const big = tmp();
    writeFileSync(join(big, "review-stats.json"), JSON.stringify({ version: 1, reviews: Array.from({ length: MAX_REVIEWS_PER_PROJECT + 5 }, (_, i) => ({ runId: `r${i}`, taskId: "t", projectId: "p", commit: "c", at: clock.toISOString(), important: 0, minor: 0, outcome: "none" })) }));
    const s2 = make(big).stats;
    await s2.recordReview(review({ runId: "letzter" }));
    const kept = await s2.list("p");
    expect(kept).toHaveLength(MAX_REVIEWS_PER_PROJECT);
    expect(kept.at(-1)?.runId).toBe("letzter");
    expect(kept[0]?.runId).toBe("r6");
  });
});

describe("Datei und Modus", () => {
  it("kaputte Datei gilt als leer mit Warnung", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "review-stats.json"), "{ kaputt");
    const warn = vi.fn();
    const { stats } = make(dir, "suggest", { ...silentLogger, warn });
    expect(await stats.list("p")).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("review-stats.json"), expect.anything());
    await stats.recordReview(review());
    expect(await stats.list("p")).toHaveLength(1);
  });

  it("learning.mode = off: kein Ereignis, Kennzahlen bleiben", async () => {
    const { events, stats } = make(tmp(), "off");
    await stats.recordReview(review());
    await stats.noteCiRed("t1", "a".repeat(40), ["x"]);
    expect(await missedEvents(events)).toHaveLength(0);
    expect((await stats.list("p"))[0]?.missed?.kind).toBe("ci");
  });

  it("Schreibfehler werfen nie", async () => {
    const dir = tmp();
    const { stats } = make(join(dir, "datei"));
    writeFileSync(join(dir, "datei"), "ist eine Datei, kein Ordner");
    await expect(stats.recordReview(review())).resolves.toBeUndefined();
    await expect(stats.noteCiRed("t1", "a", [])).resolves.toBeUndefined();
    await expect(stats.noteHumanChanges("t1", "x")).resolves.toBeUndefined();
    await expect(stats.noteMerged("t1", 1)).resolves.toBeUndefined();
    await expect(stats.noteTicket("p", { ref: "1", title: "Fix", body: "#1", labels: [] })).resolves.toBeUndefined();
    chmodSync(dir, 0o755);
  });
});

const SYSTEM_REF = { id: "test", displayName: "test" };
const url = (id: string, q = "") => `/api/projects/${id}/review-stats${q}`;
const stored = (projectId: string, agentId = "reviewer") => ({ runId: "r1", taskId: "t1", projectId, commit: "c", agentId, important: 1, minor: 2, outcome: "fix" as const });

describe("GET /api/projects/:id/review-stats: Antwort", () => {
  it("unbekanntes Projekt ergibt 404 mit Fehlerkörper", async () => {
    const h = await setup();
    const r = await h.api<unknown>("GET", url("gibt-es-nicht"));
    expect(r.status).toBe(404);
    expect(r.json).toBeTruthy();
  });

  it("Antwortschema (projectId, weeks, agents) mit den Kennzahlen des gespeicherten Reviews", async () => {
    const h = await setup();
    const p = await h.project();
    await h.quine.reviewStats.recordReview(stored(p.id));
    const r = await h.api<unknown>("GET", url(p.id));
    expect(r.status).toBe(200);
    const body = reviewStatsOverviewSchema.parse(r.json);
    expect(body.projectId).toBe(p.id);
    expect(body.weeks.reduce((n, w) => n + w.reviews, 0)).toBe(1);
    expect(body.agents).toHaveLength(1);
    expect(body.agents[0]).toMatchObject({ agentId: "reviewer", reviews: 1, adopted: 1 });
  });

  it("weeks: Standard 12, Obergrenze 26, Untergrenze 1, ungültige Werte fallen auf 12 zurück", async () => {
    const h = await setup();
    const p = await h.project();
    expect(DEFAULT_STATS_WEEKS).toBe(12);
    expect(MAX_STATS_WEEKS).toBe(26);
    const cases: [string, number][] = [
      ["", DEFAULT_STATS_WEEKS],
      ["?weeks=999", MAX_STATS_WEEKS],
      ["?weeks=0", 1],
      ["?weeks=-3", 1],
      ["?weeks=1", 1],
      ["?weeks=5", 5],
      ["?weeks=abc", DEFAULT_STATS_WEEKS],
      ["?weeks=2.5", DEFAULT_STATS_WEEKS],
    ];
    for (const [q, n] of cases) {
      const x = reviewStatsOverviewSchema.parse((await h.api<unknown>("GET", url(p.id, q))).json);
      expect(x.weeks, q).toHaveLength(n);
    }
  });

  it("Reviewer-Name stammt aus den wirksamen Agenten; unbekannte Agent-ID erscheint als ID", async () => {
    const h = await setup();
    const p = await h.project();
    await h.quine.reviewStats.recordReview(stored(p.id, "reviewer"));
    await h.quine.reviewStats.recordReview({ ...stored(p.id, "gibt-es-nicht"), runId: "r2" });
    const body = reviewStatsOverviewSchema.parse((await h.api<unknown>("GET", url(p.id))).json);
    const known = body.agents.find((a) => a.agentId === "reviewer");
    const unknown = body.agents.find((a) => a.agentId === "gibt-es-nicht");
    expect(known?.name).toBeTruthy();
    expect(unknown?.name).toBe("gibt-es-nicht");
  });
});

describe("GET /api/projects/:id/review-stats: Rechte", () => {
  it("Routenzuordnung: mindestens viewer, Recht view", async () => {
    const { ROUTE_ACCESS, ROUTE_RIGHTS } = await import("../src/roles.js");
    expect(ROUTE_ACCESS["GET /api/projects/:id/review-stats"]).toBe("viewer");
    expect(ROUTE_RIGHTS["GET /api/projects/:id/review-stats"]).toBe("view");
  });

  it("Projektrolle viewer darf lesen (200), Rolle none sieht das Projekt nicht (404)", async () => {
    const m = await mcpSetup();
    const h = m.h;
    const p = await h.project();
    await h.quine.reviewStats.recordReview(stored(p.id));
    await h.quine.projectRoles.set(p.id, m.bob.id, "viewer", SYSTEM_REF);
    await h.quine.projectRoles.set(p.id, m.carol.id, "none", SYSTEM_REF);
    const asBob = await asSession(h, m.bob.session)<unknown>("GET", url(p.id));
    expect(asBob.status).toBe(200);
    expect(reviewStatsOverviewSchema.parse(asBob.json).projectId).toBe(p.id);
    expect((await asSession(h, m.carol.session)("GET", url(p.id))).status).toBe(404);
  });
});
