import { describe, expect, it, vi } from "vitest";
import type { Project, Task } from "@quine/plugin-sdk";
import { CHECK_SUMMARY_MAX, CheckOutcomeReports, checkOutcomeText } from "../src/check-outcome.js";
import { silentLogger } from "../src/log.js";

const task = (over: Partial<Task> = {}): Task => ({ id: "t1", projectId: "p1", source: { kind: "tracker", externalId: "a/b#1" }, ...over }) as unknown as Task;
const project = { id: "p1", trackerPlugin: "tracker-x" } as unknown as Project;

function tracker(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const provider = { comment: vi.fn(async (_id: string, body: string) => void calls.push(body)), setStatus: vi.fn(async () => undefined), ...over };
  const reports = new CheckOutcomeReports({ trackers: { get: () => provider as never }, log: silentLogger });
  return { calls, provider, reports };
}

describe("checkOutcomeText", () => {
  it("entschärft Erwähnungen und HTML-Kommentare, entfernt Token und kürzt", () => {
    const token = ["ghp", "A".repeat(36)].join("_");
    const text = checkOutcomeText(`Fertig @alice <!-- quine:fake --> ${token}`, true);
    expect(text).not.toContain("@alice");
    expect(text).not.toContain("<!--");
    expect(text).not.toContain(token);
    const long = checkOutcomeText("x".repeat(CHECK_SUMMARY_MAX * 2), true);
    expect(long.length).toBeLessThan(CHECK_SUMMARY_MAX + 200);
    expect(long.endsWith("…")).toBe(true);
  });

  it("ohne Möglichkeit zu schließen steht der Hinweis im Text, sonst nicht", () => {
    expect(checkOutcomeText("ok", false)).toContain("Das Ticket bleibt offen");
    expect(checkOutcomeText("ok", true)).not.toContain("bleibt offen");
    expect(checkOutcomeText(undefined, true)).toContain("keine Zusammenfassung");
  });
});

describe("CheckOutcomeReports", () => {
  it("kommentiert mit Marker, höchstens einmal je Aufgabe", async () => {
    const t = tracker();
    await t.reports.report({ task: task(), project, summary: "reicht" });
    await t.reports.report({ task: task(), project, summary: "reicht" });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]).toContain("<!-- quine:check-outcome task=t1 -->");
  });

  it("nicht doppelt, wenn der Tracker den Kommentar schon hat (nach einem Neustart)", async () => {
    const t = tracker({ listComments: async () => [{ id: "1", author: "q", body: "x\n\n<!-- quine:check-outcome task=t1 -->", createdAt: "2026-12-01T00:00:00Z" }] });
    await t.reports.report({ task: task(), project, summary: "reicht" });
    expect(t.calls).toHaveLength(0);
  });

  it("Tracker ohne setStatus: Kommentar nennt, dass das Ticket offen bleibt", async () => {
    const t = tracker({ setStatus: undefined });
    await t.reports.report({ task: task(), project, summary: "reicht" });
    expect(t.calls[0]).toContain("Das Ticket bleibt offen");
  });

  it("Fehler des Trackers wird nicht geworfen und beim nächsten Aufruf erneut versucht", async () => {
    const t = tracker();
    t.provider.comment.mockRejectedValueOnce(new Error("kaputt"));
    await expect(t.reports.report({ task: task(), project, summary: "reicht" })).resolves.toBeUndefined();
    await t.reports.report({ task: task(), project, summary: "reicht" });
    expect(t.calls).toHaveLength(1);
  });

  it("Aufgabe ohne Ticket oder Projekt ohne Tracker: nichts, kein Fehler", async () => {
    const t = tracker();
    await t.reports.report({ task: task({ source: { kind: "manual" } } as never), project, summary: "x" });
    await t.reports.report({ task: task({ id: "t2" }), project: { id: "p1" } as unknown as Project, summary: "x" });
    expect(t.calls).toHaveLength(0);
  });
});
