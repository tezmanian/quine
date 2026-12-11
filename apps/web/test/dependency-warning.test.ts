import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { DependencyWarnings } from "@/components/dependency-warnings";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import { catalogWithFallback } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { groupBoard } from "@/lib/board";
import { dependencyWarnings } from "@/lib/dependency-warning";
import { buildTimeline } from "@/lib/task-timeline";
import type { TaskView } from "@/lib/types";
import { tDe } from "./helpers/i18n";

vi.mock("@/app/actions", () => ({ taskControlAction: async () => undefined }));

const task = (over: Partial<TaskView> = {}): TaskView => ({
  id: "w".repeat(12),
  projectId: "p1",
  title: "wartet",
  body: "",
  source: { kind: "tracker", externalId: "acme/widgets#49" },
  status: "queued",
  priority: 1,
  dependsOn: ["b".repeat(12)],
  createdAt: "2026-12-06T10:00:00.000Z",
  updatedAt: "2026-12-06T10:00:00.000Z",
  blockedBy: [{ id: "b".repeat(12), status: "cancelled", ignorable: true }],
  ...over,
});
const blocker = (over: Partial<TaskView> = {}): TaskView => task({ id: "b".repeat(12), title: "Blocker", status: "cancelled", dependsOn: [], blockedBy: [], source: { kind: "tracker", externalId: "acme/widgets#117" }, ...over });

const render = (user: CurrentUser, child: ReactElement): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "de", catalog: catalogWithFallback("de"), timeZone: "UTC", children: createElement(CurrentUserProvider, { user, children: child }) }));

describe("dependencyWarnings", () => {
  it("„wartet auf #117 – abgebrochen“ mit Ticketnummer und Zustandswort; ohne Ticket die gekürzte ID", () => {
    const byId = new Map([["b".repeat(12), blocker()]]);
    expect(dependencyWarnings(tDe, task(), byId)).toEqual([{ id: "b".repeat(12), ref: "#117", status: "cancelled", text: "wartet auf #117 – abgebrochen", ignorable: true }]);
    const chat = new Map([["b".repeat(12), blocker({ source: { kind: "chat" } })]]);
    expect(dependencyWarnings(tDe, task({ blockedBy: [{ id: "b".repeat(12), status: "failed", ignorable: true }] }), chat)[0]?.text).toBe("wartet auf bbbbbbbb – fehlgeschlagen");
    expect(dependencyWarnings(tDe, task({ blockedBy: [{ id: "b".repeat(12), status: "rejected" }] }), byId)[0]).toMatchObject({ text: "wartet auf #117 – abgelehnt", ignorable: false });
  });
  it("keine Warnung ohne blockedBy (auch ignoriert oder per Ticket erfüllt)", () => {
    expect(dependencyWarnings(tDe, task({ blockedBy: [] }), new Map())).toEqual([]);
  });
});

describe("Board", () => {
  it("die Karte der wartenden Aufgabe trägt die Warnung; ohne wartende Phase (running) keine", () => {
    const dep = blocker();
    const columns = groupBoard([dep, task()], { t: tDe });
    const entry = columns.flatMap((c) => c.tasks).find((e) => e.task.title === "wartet");
    expect(entry?.warnings.map((w) => w.text)).toEqual(["wartet auf #117 – abgebrochen"]);
    const running = groupBoard([dep, task({ status: "running" })], { t: tDe }).flatMap((c) => c.tasks).find((e) => e.task.title === "wartet");
    expect(running?.warnings).toEqual([]);
  });
  it("eine ignorierte Abhängigkeit (nicht mehr in blockedBy) erzeugt keine Warnung und kein „wartet auf“", () => {
    const dep = blocker();
    const ignored = task({ blockedBy: [], ignoredDependencies: [dep.id] });
    const entry = groupBoard([dep, ignored], { t: tDe }).flatMap((c) => c.tasks).find((e) => e.task.title === "wartet");
    expect(entry).toMatchObject({ warnings: [], blocked: false, waitingFor: [] });
  });
});

describe("DependencyWarnings", () => {
  const warnings = dependencyWarnings(tDe, task(), new Map([["b".repeat(12), blocker()]]));
  it("Knopf „Abhängigkeit ignorieren“ nur mit dem Recht", () => {
    const allowed = render({ actions: { ignoreDependency: true } }, createElement(DependencyWarnings, { taskId: "w", warnings }));
    expect(allowed).toContain("wartet auf #117 – abgebrochen");
    expect(allowed).toContain('data-testid="ignore-dependency"');
    expect(allowed).toContain("Abhängigkeit ignorieren");
    const denied = render({ actions: { ignoreDependency: false } }, createElement(DependencyWarnings, { taskId: "w", warnings }));
    expect(denied).toContain("wartet auf #117 – abgebrochen");
    expect(denied).not.toContain(`data-testid="ignore-dependency"`);
  });
  it("kein Knopf bei nicht ignorierbarem Blocker; ohne Warnungen nichts", () => {
    const html = render({ actions: { ignoreDependency: true } }, createElement(DependencyWarnings, { taskId: "w", warnings: warnings.map((w) => ({ ...w, ignorable: false })) }));
    expect(html).not.toContain(`data-testid="ignore-dependency"`);
    expect(render({ actions: { ignoreDependency: true } }, createElement(DependencyWarnings, { taskId: "w", warnings: [] }))).toBe("");
  });
});

describe("Verlauf", () => {
  it("„Abhängigkeit #117 ignoriert von Ada“ zur Zeit des Ignorierens", () => {
    const entries = buildTimeline(
      tDe,
      { createdAt: "2026-01-01T09:00:00Z", createdBy: "system", ignoredLog: [{ dependencyId: "b".repeat(12), by: "u1", at: "2026-01-02T09:00:00Z" }] },
      [],
      [],
      [],
      [{ id: "u1", displayName: "Ada" }],
      () => "#117",
    );
    expect(entries.map((e) => e.text)).toEqual(["Aufgabe angelegt von system", "Abhängigkeit #117 ignoriert von Ada"]);
  });
});
