import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { RunDownloads } from "@/components/run-downloads";
import { LiveLog } from "@/components/live-log";
import { buildTimeline } from "@/lib/task-timeline";
import { tDe } from "./helpers/i18n";
import type { AgentEvent } from "@quine/plugin-sdk";
import type { Run } from "@/lib/types";

const render = (el: ReactElement): string => renderToStaticMarkup(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), timeZone: "UTC", children: el }));
const patch = { bytes: 10, createdAt: "2026-12-09T10:00:00.000Z" };

describe("RunDownloads", () => {
  it("Log-Link immer, mit Dateiname quine-<Aufgabe>-<Lauf>.log.txt", () => {
    for (const status of ["succeeded", "failed", "running"] as const) {
      const html = render(createElement(RunDownloads, { taskId: "t1", run: { id: "r1", status, patch: null } }));
      expect(html).toContain('href="/api/runs/r1/log"');
      expect(html).toContain('download="quine-t1-r1.log.txt"');
      expect(html).toContain("Log herunterladen");
      expect(html).not.toContain("/patch");
    }
  });

  it("Patch-Link nur bei gescheitertem Lauf mit Patch", () => {
    const failed = render(createElement(RunDownloads, { taskId: "t1", run: { id: "r1", status: "failed", patch } }));
    expect(failed).toContain('href="/api/runs/r1/patch"');
    expect(failed).toContain('download="quine-t1-r1.patch"');
    expect(render(createElement(RunDownloads, { taskId: "t1", run: { id: "r1", status: "succeeded", patch } }))).not.toContain("/patch");
    expect(render(createElement(RunDownloads, { taskId: "t1", run: { id: "r1", status: "failed", patch: null } }))).not.toContain("/patch");
  });
});

describe("LiveLog: Versuche und Uhrzeit", () => {
  const msg = (text: string): AgentEvent => ({ type: "message", text });
  const line = (text: string, time: string, seq: number) => ({ runId: "r1", at: `2026-12-09T${time}.000Z`, seq, event: msg(text) });
  const red = (r: number, time: string, seq: number) => line(`Prüfung vor dem Push: rot: Code 1 (Runde ${r} von 2, 3 s)`, time, seq);
  const runs = [{ id: "r1", phase: "build", status: "failed", patch }];
  const show = (lines: ReturnType<typeof line>[]) => render(createElement(LiveLog, { taskId: "t1", runs, log: { lines, truncated: [], loading: false } }));

  it("ein Versuch: keine Überschrift; Prüfzeile mit Uhrzeit; Links beim Lauf", () => {
    const html = show([red(0, "19:27:05", 1), red(1, "19:28:05", 2)]);
    expect(html).not.toContain("Versuch");
    expect(html).toContain("19:27");
    expect(html).toContain('data-testid="run-downloads-r1"');
    expect(html).toContain("/api/runs/r1/patch");
  });

  it("mehrere Versuche: Überschrift „Versuch N · HH:MM“", () => {
    const html = show([red(0, "19:27:05", 1), red(1, "19:28:05", 2), red(0, "19:40:00", 3)]);
    expect(html).toContain("Versuch 1 · 19:27");
    expect(html).toContain("Versuch 2 · 19:40");
  });
});

describe("Verlauf: Einträge mit Lauf tragen die runId", () => {
  it("Lauf gestartet/beendet haben runId, andere nicht", () => {
    const run: Run = { id: "r9", taskId: "t", phase: "build", agent: "a", status: "failed", startedAt: "2026-12-09T10:00:00Z", finishedAt: "2026-12-09T10:05:00Z" };
    const entries = buildTimeline(tDe, { createdAt: "2026-12-09T09:00:00Z", createdBy: "system" }, [run], [], [], []);
    expect(entries.filter((e) => e.runId === "r9")).toHaveLength(2);
    expect(entries[0]?.runId).toBeUndefined();
  });
});

describe("Aufbewahrung: gelöschter Verlauf und Patch", () => {
  const runs = [{ id: "r1", phase: "build", status: "failed" }];
  const show = (deleted: string[]) => render(createElement(LiveLog, { taskId: "t1", runs, log: { lines: [], truncated: [], deleted, loading: false } }));

  it("Hinweis „Verlauf gelöscht“ nur bei gelöschtem Verlauf", () => {
    expect(show(["r1"])).toContain("Verlauf gelöscht (Aufbewahrung)");
    expect(show([])).not.toContain("Verlauf gelöscht");
  });

  it("Hinweis „Patch gelöscht“ nur ohne Patch und mit patchDeleted", () => {
    expect(render(createElement(RunDownloads, { taskId: "t1", run: { id: "r1", status: "failed", patch: null, patchDeleted: true } }))).toContain("Patch gelöscht (Aufbewahrung)");
    expect(render(createElement(RunDownloads, { taskId: "t1", run: { id: "r1", status: "failed", patch: null } }))).not.toContain("Patch gelöscht");
  });
});
