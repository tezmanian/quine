import { describe, expect, it } from "vitest";
import type { FactoryEvent, Run, Task, TaskStatus } from "@quine/plugin-sdk";
import { UsageSummary, formatUsdDe, ticketSummaryText } from "../src/usage-summary.js";
import { silentLogger } from "../src/log.js";
import type { RunUsageEntry } from "../src/run-usage.js";

const task = (over: Partial<Task> = {}): Task => ({
  id: "t1",
  projectId: "p1",
  title: "T",
  body: "",
  source: { kind: "tracker", externalId: "5" },
  status: "done",
  priority: 0,
  dependsOn: [],
  createdAt: "2026-12-10T10:00:00.000Z",
  updatedAt: "2026-12-10T12:30:00.000Z",
  ...over,
});
const entry = (stage: RunUsageEntry["stage"], over: Partial<RunUsageEntry> = {}): RunUsageEntry => ({ taskId: "t1", projectId: "p1", stage, at: "2026-12-10T11:00:00.000Z", ...over });
const runs: Run[] = [{ id: "r1", taskId: "t1", phase: "build", agent: "a", status: "succeeded", finishedAt: "2026-12-10T12:00:00.000Z" }];

describe("ticketSummaryText", () => {
  it("Tabelle, Summe, Dauer, Nachbesserungen und Marker", () => {
    const text = ticketSummaryText(
      task(),
      runs,
      [
        entry("plan", { tokens: 1000, costUsd: 0.5, models: [{ model: "m-a" }] }),
        entry("build", { tokens: 2_000_000, costUsd: 1234.5, models: [{ model: "m-b" }] }),
        entry("ci-fix", { tokens: 10, costUsd: 0.001 }),
        entry("build", { tokens: 5, costUsd: 0 }),
      ],
    );
    expect(text).toContain("| Plan | 1 | m-a | 1.000 | 0,50 $ |");
    expect(text).toContain("| Umsetzung | 2 | m-b | 2.000.005 | 1.234,50 $ |");
    expect(text).toContain("| CI-Reparatur | 1 | – | 10 | < 0,01 $ |");
    expect(text).toContain("| **Summe** | 4 | | 2.001.015 | 1.235,00 $ |");
    expect(text).toContain("Dauer: 2 Std. 0 Min. · Nachbesserungen: 2");
    expect(text).not.toContain("unvollständig");
    expect(text).toMatch(/<!-- quine:usage-summary task=t1 -->$/);
  });

  it("markiert eine unvollständige Summe", () => {
    expect(ticketSummaryText(task(), [], [entry("plan", { tokens: 5 })])).toContain("(unvollständig)");
  });

  it("entschärft Modellnamen", () => {
    const text = ticketSummaryText(task(), [], [entry("plan", { costUsd: 1, models: [{ model: "@admin <!-- x --> a|b" }] })]);
    expect(text).not.toContain("<!-- x");
    expect(text).not.toMatch(/@(?!​)/);
    expect(text).toContain("a\\|b");
  });

  it("formatiert Beträge", () => {
    expect(formatUsdDe(0)).toBe("0,00 $");
    expect(formatUsdDe(0.004)).toBe("< 0,01 $");
    expect(formatUsdDe(0.01)).toBe("0,01 $");
  });
});

describe("UsageSummary", () => {
  const setup = (opts: { task?: Task; entries?: RunUsageEntry[]; on?: boolean } = {}) => {
    const sent = new Set<string>();
    const comments: string[] = [];
    const t = opts.task ?? task();
    const s = new UsageSummary({
      getTask: async () => t,
      listRuns: async () => runs,
      entries: async () => opts.entries ?? [entry("plan", { tokens: 1, costUsd: 1 })],
      enabled: () => opts.on ?? true,
      postComment: async (_id, key, body) => {
        if (sent.has(key)) return; // wie Intake.postComment: einmal je Schlüssel
        sent.add(key);
        comments.push(body);
      },
      log: silentLogger,
    });
    const ev = (status: TaskStatus): FactoryEvent => ({ type: "task.status", taskId: "t1", status, via: "merged" as never });
    return { s, comments, ev };
  };

  it("schreibt genau einen Kommentar, auch bei mehreren Ereignissen", async () => {
    const { s, comments, ev } = setup();
    await s.handle(ev("done"));
    await s.handle(ev("done"));
    await s.handle(ev("cancelled"));
    expect(comments).toHaveLength(1);
  });

  it("off, failed, kein Ticket, Systemaufgabe und keine Läufe ergeben keinen Kommentar", async () => {
    const cases = [
      [setup({ on: false }), "done"],
      [setup(), "failed"],
      [setup(), "running"],
      [setup({ task: task({ source: { kind: "chat" } }) }), "done"],
      [setup({ task: task({ createdBy: "system:learning" }) }), "done"],
      [setup({ entries: [] }), "done"],
    ] as const;
    for (const [c, status] of cases) {
      await c.s.handle(c.ev(status));
      expect(c.comments).toEqual([]);
    }
  });
});
