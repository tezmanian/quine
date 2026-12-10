// @vitest-environment jsdom
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ArchiveTable, PROJECT_COLUMNS } from "@/components/archive-table";
import { LastRun } from "@/components/last-run";
import { LiveLog, useRunLog } from "@/components/live-log";
import { TaskTimeline } from "@/components/task-timeline";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { TaskView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const jar = vi.hoisted(() => ({ cookies: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (n: string) => (jar.cookies[n] === undefined ? undefined : { value: jar.cookies[n] }) }),
  headers: async () => ({ get: () => null }),
}));
vi.mock("@/components/events-provider", () => ({ useEvents: () => ({ generation: 0 }), useQuineEvents: () => undefined }));
vi.mock("next/link", () => ({ default: ({ href, children }: { href: string; children: unknown }) => <a href={href}>{children as never}</a> }));

const AT = "2026-12-10T14:04:30Z";
const ZONE = /\bUTC\b/;

const task = (id: string, updatedAt: string): TaskView =>
  ({ id, projectId: "p", title: `Aufgabe ${id}`, status: "merged", priority: 1, updatedAt, createdAt: AT, createdBy: "x", source: { kind: "manual" }, blockedBy: [] }) as unknown as TaskView;

const html = async (el: Promise<ReactElement>) => renderToStaticMarkup(await el);

describe("Server-Komponenten (Prozess-TZ UTC)", () => {
  beforeEach(() => {
    jar.cookies = {};
    delete process.env.QUINE_TIMEZONE;
  });

  it("Verlauf: Cookie Europe/Berlin => 15:04:30 ohne Zusatz", async () => {
    jar.cookies["quine-tz"] = "Europe/Berlin";
    const out = await html(TaskTimeline({ entries: [{ at: AT, text: "Review-Agent: Keine Befunde.", color: "#000" }], taskId: "t" }));
    expect(out).toContain(">15:04:30<");
    expect(out).not.toMatch(ZONE);
  });

  it("Verlauf: QUINE_TIMEZONE ohne Cookie; UTC-Rückfall mit Kennzeichnung", async () => {
    process.env.QUINE_TIMEZONE = "Europe/Berlin";
    expect(await html(TaskTimeline({ entries: [{ at: AT, text: "x", color: "#000" }], taskId: "t" }))).toContain(">15:04:30<");
    delete process.env.QUINE_TIMEZONE;
    expect(await html(TaskTimeline({ entries: [{ at: AT, text: "x", color: "#000" }], taskId: "t" }))).toMatch(/>14:04:30\s?UTC</);
  });

  it("Archiv und Projekt-Tabelle: Datum und Uhrzeit in Berlin, Rückfall mit UTC", async () => {
    jar.cookies["quine-tz"] = "Europe/Berlin";
    const props = { tasks: [task("a", AT)], sort: { sort: "updatedAt", dir: "desc" as const }, sortHref: () => "/" };
    const archive = await html(ArchiveTable(props));
    expect(archive).toContain(">10.12.2026, 15:04<");
    expect(archive).toContain('dateTime="2026-12-10T14:04:30Z"');
    const project = await html(ArchiveTable({ ...props, columns: PROJECT_COLUMNS }));
    expect(project).toContain(">10.12.2026, 15:04<");
    jar.cookies = {};
    expect(await html(ArchiveTable({ ...props, columns: PROJECT_COLUMNS }))).toMatch(/>10\.12\.2026, 14:04\s?UTC</);
  });

  it("Sortierung bleibt am vollen Zeitstempel (Reihenfolge der Eingabe unverändert)", async () => {
    jar.cookies["quine-tz"] = "Europe/Berlin";
    const out = await html(ArchiveTable({ tasks: [task("b", "2026-12-10T14:04:59Z"), task("a", "2026-12-10T14:04:01Z")], sort: { sort: "updatedAt", dir: "desc" }, sortHref: () => "/" }));
    expect(out.indexOf("Aufgabe b")).toBeLessThan(out.indexOf("Aufgabe a"));
  });
});

describe("Client-Komponenten (jsdom)", () => {
  let container: HTMLDivElement;
  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ truncated: false, events: [{ at: AT, seq: 1, event: { type: "message", text: "Keine Befunde." } }] }) })),
    );
  });
  afterEach(() => {
    container.remove();
    vi.unstubAllGlobals();
  });

  const mount = async (el: ReactElement, timeZone: string, isFallbackUtc = false) => {
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <I18nProvider locale="de" catalog={getCatalog("de")} timeZone={timeZone} isFallbackUtc={isFallbackUtc}>
          {el}
        </I18nProvider>,
      );
    });
    await act(async () => {});
    return root;
  };
  const runs = [{ id: "r1", phase: "review", status: "succeeded" }];
  function Log() {
    return <LiveLog taskId="t" runs={runs} log={useRunLog(runs)} />;
  }

  it("Live-Log: 15:04:30 in Berlin", async () => {
    await mount(<Log />, "Europe/Berlin");
    const time = container.querySelector('[data-testid="log-time"]');
    expect(time?.textContent).toBe("15:04:30");
  });

  it("Live-Log: Rückfall zeigt UTC", async () => {
    await mount(<Log />, "UTC", true);
    expect(container.querySelector('[data-testid="log-time"]')?.textContent).toMatch(/^14:04:30\s?UTC$/);
  });

  it("Laufkarte: 15:04:30 in Berlin, im Rückfall mit UTC", async () => {
    const root = await mount(<LastRun taskId="t" runs={runs} />, "Europe/Berlin");
    const times = () => [...container.querySelectorAll('[data-testid="last-run"] time')].map((e) => e.textContent);
    expect(times()).toEqual(["15:04:30"]);
    await act(async () => root.unmount());
    await mount(<LastRun taskId="t" runs={runs} />, "UTC", true);
    expect(times()[0]).toMatch(/^14:04:30\s?UTC$/);
  });
});
