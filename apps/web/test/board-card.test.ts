import { describe, expect, it } from "vitest";
import { tDe, tEn } from "./helpers/i18n";
import { cardNote, cardPauseControl, jobNote, taskPausedChip, priorityChip, shortDuration, statusChipText, ticketNumber } from "@/lib/board-card";
import type { BoardTask } from "@/lib/board";
import type { TaskView } from "@/lib/types";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const MIN = 60_000;
const H = 60 * MIN;

const task = (over: Partial<TaskView> = {}): TaskView => ({
  id: "t1",
  projectId: "p1",
  title: "x",
  body: "",
  source: { kind: "chat" },
  status: "planning",
  priority: 2,
  dependsOn: [],
  createdAt: ago(H),
  updatedAt: ago(H),
  blockedBy: [],
  ...over,
});
const entry = (t: TaskView, blockerRefs: string[] = []): Pick<BoardTask, "task" | "blocked" | "blockerRefs"> => ({ task: t, blocked: blockerRefs.length > 0, blockerRefs });

describe("ticketNumber", () => {
  it("#80 aus externalId, in allen Schreibweisen", () => {
    for (const id of ["80", "#80", "owner/repo#80"]) expect(ticketNumber(task({ source: { kind: "tracker", externalId: id } }))).toBe("#80");
  });
  it("bei Chat-Aufgaben und ohne Nummer nichts", () => {
    expect(ticketNumber(task({ source: { kind: "chat", externalId: "5" } }))).toBeUndefined();
    expect(ticketNumber(task({ source: { kind: "tracker" } }))).toBeUndefined();
    expect(ticketNumber(task({ source: { kind: "tracker", externalId: "abc" } }))).toBeUndefined();
  });
});

describe("priorityChip", () => {
  it("nur Priorität 0 und 1", () => {
    expect(priorityChip(tDe, 0)).toBe("Prio 0");
    expect(priorityChip(tDe, 1)).toBe("Prio 1");
    expect(priorityChip(tDe, 2)).toBeUndefined();
    expect(priorityChip(tDe, 9)).toBeUndefined();
  });
});

describe("statusChipText", () => {
  it("kurze Texte je Zustand", () => {
    expect(statusChipText(tDe, { status: "awaiting-approval" })).toBe("Plan bereit");
    expect(statusChipText(tDe, { status: "running" })).toBe("Baut");
    expect(statusChipText(tDe, { status: "in-review", pullRequest: { number: 84, url: "u" } })).toBe("PR #84");
    expect(statusChipText(tDe, { status: "in-review" })).toBe("In Prüfung");
    expect(statusChipText(tDe, { status: "done", pullRequest: { number: 84, url: "u" } })).toBe("Gemergt");
    expect(statusChipText(tDe, { status: "done" })).toBe("Erledigt");
    expect(statusChipText(tDe, { status: "waiting-for-info" })).toBe("Wartet");
    expect(statusChipText(tDe, { status: "queued" }, true)).toBe("Wartet");
    expect(statusChipText(tDe, { status: "queued" })).toBe("Bereit");
  });
});

describe("cardNote", () => {
  it("Blocker: „auf #80, #81“", () => {
    expect(cardNote(tDe, entry(task({ status: "queued" }), ["#80", "#81"]), NOW)).toBe("auf #80, #81");
  });
  it("Laufzeit bei laufendem Lauf", () => {
    expect(cardNote(tDe, entry(task({ status: "running", runningSince: ago(23 * MIN + 5000) })), NOW)).toBe("23 min");
    expect(cardNote(tDe, entry(task({ status: "running" })), NOW)).toBe("");
  });
  it("„seit 4 h“ bei wartender Freigabe", () => {
    expect(cardNote(tDe, entry(task({ status: "awaiting-approval", updatedAt: ago(4 * H + 10 * MIN) })), NOW)).toBe("seit 4 h");
  });
  it("ohne CI-Wert leer", () => {
    expect(cardNote(tDe, entry(task({ status: "in-review", pullRequest: { number: 1, url: "u" } })), NOW)).toBe("");
  });
  it("CI läuft/rot bei offenem PR in Prüfung; grün und andere Zustände nichts", () => {
    const pr = (ci: "running" | "failed" | "passed") => ({ number: 1, url: "u", ci });
    expect(cardNote(tDe, entry(task({ status: "in-review", pullRequest: pr("running") })), NOW)).toBe("CI läuft");
    expect(cardNote(tDe, entry(task({ status: "in-review", pullRequest: pr("failed") })), NOW)).toBe("CI rot");
    expect(cardNote(tDe, entry(task({ status: "in-review", pullRequest: pr("passed") })), NOW)).toBe("");
    expect(cardNote(tDe, entry(task({ status: "done", pullRequest: pr("failed") })), NOW)).toBe("");
    expect(cardNote(tDe, entry(task({ status: "in-review", pullRequest: pr("failed") }), ["#80"]), NOW)).toBe("auf #80");
  });
  it("Dauer: min, h, d", () => {
    expect(shortDuration(5_000)).toBe("1 min");
    expect(shortDuration(59 * MIN)).toBe("59 min");
    expect(shortDuration(5 * H)).toBe("5 h");
    expect(shortDuration(72 * H)).toBe("3 d");
  });
});

describe("jobNote", () => {
  it("Art · Worker · Laufzeit", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    const job = { kindText: "baut", shortName: "worker-ab12", startedAt: "2026-12-09T11:48:00Z" };
    expect(jobNote(job, now)).toBe("baut · worker-ab12 · 12 min");
    expect(jobNote(job, undefined)).toBe("baut · worker-ab12");
  });
});

describe("cardNote: pausierte Aufgabe", () => {
  const paused = { at: "2026-12-10T09:00:00.000Z", by: "ada" };
  const e = (t: TaskView) => ({ ...entry(t), taskPaused: true as const });
  it("zeigt keine Wartezeit und keinen Text doppelt (der Chip „Pausiert“ sagt es)", () => {
    expect(cardNote(tDe, e(task({ status: "awaiting-approval", updatedAt: ago(3 * H), paused })), NOW)).toBe("");
    expect(cardNote(tDe, e(task({ status: "failed", paused })), NOW)).toBe("");
  });
  it("Chip „Pausiert“ je Zustand, de und en", () => {
    expect(taskPausedChip(tDe, e(task({ status: "queued", paused })))).toBe("Pausiert");
    expect(taskPausedChip(tEn, e(task({ status: "running", paused })))).toBe("Paused");
    expect(taskPausedChip(tDe, e(task({ status: "done", paused })))).toBeUndefined();
    expect(taskPausedChip(tDe, entry(task({ status: "queued" })))).toBeUndefined();
  });
  it("Knopf je Zustand: pause, resume, keiner (Endzustand, Projekt pausiert)", () => {
    expect(cardPauseControl(task({ status: "queued" }), false)).toBe("pause");
    expect(cardPauseControl(task({ status: "queued", paused }), false)).toBe("resume");
    expect(cardPauseControl(task({ status: "done" }), false)).toBeUndefined();
    expect(cardPauseControl(task({ status: "queued" }), true)).toBeUndefined();
    expect(cardPauseControl(task({ status: "queued", paused }), true)).toBeUndefined();
  });
  it("Projektpause: keine Notiz „Projekt pausiert“ je Karte", () => {
    expect(cardNote(tDe, { ...entry(task({ status: "queued" })), paused: true }, NOW)).toBe("");
  });
  it("ein laufender Job zeigt weiter die Laufzeit; Endzustände zeigen nichts", () => {
    expect(cardNote(tDe, e(task({ status: "running", runningSince: ago(5 * MIN), paused })), NOW)).toBe("5 min");
    expect(cardNote(tDe, e(task({ status: "done", paused })), NOW)).toBe("");
    expect(cardNote(tDe, e(task({ status: "cancelled", paused })), NOW)).toBe("");
  });
  it("ohne Pause bleibt die Notiz leer", () => {
    expect(cardNote(tDe, entry(task({ status: "planning" })), NOW)).toBe("");
  });
});

describe("statusChipText bei PR-Gruppen (Entscheidung 0039)", () => {
  const pr = { number: 1, url: "u" };
  const m = (repo: string, over: Record<string, unknown> = {}) => ({ repo, number: 1, url: "u", ...over });
  const chip = (group: ReturnType<typeof m>[], status?: "open" | "merging" | "stopped" | "merged") => statusChipText(tDe, { status: "in-review", pullRequest: pr, prGroup: group, ...(status ? { prGroupStatus: status } : {}) });
  it("zeigt „3 PRs“, solange der gemeinsame Stand unbekannt ist", () => {
    expect(chip([m("a"), m("b"), m("c")], "open")).toBe("3 PRs");
  });
  it("hängt den gemeinsamen Stand an", () => {
    expect(chip([m("a", { ci: "passed" }), m("b", { ci: "passed" })])).toBe("2 PRs · alle grün");
    expect(chip([m("a", { ci: "passed" }), m("b", { ci: "failed" })])).toBe("2 PRs · ein PR rot");
    expect(chip([m("a", { ci: "running" }), m("b", { ci: "passed" })])).toBe("2 PRs · läuft");
    expect(chip([m("a", { merged: true }), m("b")], "merging")).toBe("2 PRs · teilweise gemergt");
    expect(chip([m("a"), m("b")], "stopped")).toBe("2 PRs · angehalten");
    expect(statusChipText(tEn, { status: "in-review", pullRequest: pr, prGroup: [m("a"), m("b")], prGroupStatus: "stopped" })).toBe("2 PRs · stopped");
  });
  it("ein Mitglied oder keine Gruppe: wie bisher „PR #n“", () => {
    expect(chip([m("a")])).toBe("PR #1");
    expect(statusChipText(tDe, { status: "in-review", pullRequest: pr })).toBe("PR #1");
  });
});

describe("Chip-Zeilen der Board-Karte", () => {
  it("brechen um, statt abzuschneiden", async () => {
    const { CARD_CHIP_ROW_CLASS, CARD_HEAD_CLASS } = await import("@/lib/board-card");
    for (const c of [CARD_CHIP_ROW_CLASS, CARD_HEAD_CLASS]) {
      expect(c.split(" ")).toContain("flex-wrap");
      expect(c).not.toMatch(/nowrap/);
    }
  });
  it("Board-Seite nutzt die Klassen und gibt dem Status-Chip den vollen Text als title", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../src/app/(app)/board/page.tsx", import.meta.url), "utf8");
    expect(src).toContain("className={CARD_CHIP_ROW_CLASS}");
    expect(src).toContain("className={CARD_HEAD_CLASS}");
    expect(src).toMatch(/data-testid="task-status-chip"/);
    expect(src).toMatch(/title=\{statusChipText\(t, task, blocked\)\}/);
  });
});

describe("Zerlegung (Entscheidung 0040, Baustein B)", () => {
  const split = (over: Partial<NonNullable<TaskView["split"]>["progress"]> = {}): NonNullable<TaskView["split"]> => ({ planId: "p", approvedBy: "ada", approvedAt: ago(H), parts: [], progress: { total: 5, done: 2, active: 1, open: 2, problem: 0, ...over }, complete: true });
  it("splitChip: „2/5 Teile“ mit Aufschlüsselung im Titel; ohne Zerlegung nichts", async () => {
    const { splitChip } = await import("@/lib/board-card");
    expect(splitChip(tDe, task({ split: split() }))).toEqual({ text: "2/5 Teile", title: "Zerlegt: 2 erledigt, 1 in Arbeit, 2 offen" });
    expect(splitChip(tEn, task({ split: split() }))?.text).toBe("2/5 parts");
    expect(splitChip(tDe, task())).toBeUndefined();
  });
  it("Status-Chip der zerlegten Aufgabe: „Zerlegt“ statt „Bereit/Wartet“", () => {
    expect(statusChipText(tDe, task({ status: "queued", split: split() }))).toBe("Zerlegt");
    expect(statusChipText(tDe, task({ status: "approved", split: split() }), true)).toBe("Zerlegt");
    expect(statusChipText(tEn, task({ status: "queued", split: split() }))).toBe("Split");
    // ohne Zerlegung unverändert
    expect(statusChipText(tDe, task({ status: "queued" }))).toBe("Bereit");
    // andere Status bleiben
    expect(statusChipText(tDe, task({ status: "done", split: split() }))).toBe("Erledigt");
  });
});
