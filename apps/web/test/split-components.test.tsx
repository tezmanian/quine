// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Plan } from "@quine/plugin-sdk";
import { CurrentUserProvider, ProjectScope, type CurrentUser } from "@/components/current-user";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { tDe } from "./helpers/i18n";
import type { PendingSplit, SplitView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/app/actions", () => ({ taskControlAction: vi.fn(async () => ({ ok: true as const, message: "ok" })) }));
vi.mock("next/link", () => ({ default: (props: { href: string; children?: unknown; [k: string]: unknown }) => createElement("a", { ...props, href: props.href }) }));

const { SplitApproval, SplitProgressPanel } = await import("@/components/split-parts");
const { PlanCard } = await import("@/components/plan-card");

const pending = (over: Partial<PendingSplit> = {}): PendingSplit => ({
  planId: "pl1",
  reason: "Zu groß für einen PR",
  sharedContext: "Gemeinsamer Hintergrund",
  parts: [
    { index: 1, title: "core: Basis", goal: "Basis bauen", scope: "Nur Kern", acceptance: "Tests grün", files: ["src/a.ts"], dependsOn: [] },
    { index: 2, title: "web: <b>Anzeige</b>", goal: "Anzeigen", scope: "Oberfläche", acceptance: "", files: [], dependsOn: [1], kind: "feature" },
    { index: 3, title: "docs: Doku", goal: "Doku", scope: "", acceptance: "", files: [], dependsOn: [1, 2] },
  ],
  ...over,
});
const view = (over: Partial<SplitView> = {}): SplitView => ({
  planId: "pl1",
  approvedBy: "ada",
  approvedAt: "2026-12-13T10:00:00Z",
  parts: [
    { index: 1, title: "core: Basis", dependsOn: [], externalId: "acme/w#100", url: "https://github.com/acme/w/issues/100", taskId: "t100", status: "done" },
    { index: 2, title: "web: Anzeige", dependsOn: [1], externalId: "acme/w#101", url: "https://github.com/acme/w/issues/101", taskId: "t101", status: "running" },
    { index: 3, title: "docs: Doku", dependsOn: [1, 2], externalId: "acme/w#102", url: "https://github.com/acme/w/issues/102" },
    { index: 4, title: "x: Abbruch", dependsOn: [], externalId: "acme/w#103", url: "javascript:alert(1)", taskId: "t103", status: "cancelled" },
    { index: 5, title: "y: Neu", dependsOn: [] },
  ],
  progress: { total: 5, done: 1, active: 1, open: 3, problem: 1 },
  complete: true,
  ...over,
});

const admin: CurrentUser = { id: "u1", role: "member", actions: {}, projects: { p1: { role: "maintainer", rights: [], actions: { decidePlan: true } } } };

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});
const show = async (el: ReactElement): Promise<void> => {
  await act(async () => {
    root.render(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), timeZone: "UTC", children: createElement(CurrentUserProvider, { user: admin, children: createElement(ProjectScope, { projectId: "p1", children: el }) }) }));
  });
};
const all = (id: string): HTMLElement[] => [...host.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const one = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`);

const plan: Plan = { id: "pl1", taskId: "t1", summary: "Zerlegung in 3 Teil-Tickets: Zu groß", steps: ["Teil 1: core"], files: [], risks: [], tests: [] } as unknown as Plan;
const card = (extra: Record<string, unknown> = {}) => createElement(PlanCard, { taskId: "t1", plan, number: 1, status: "awaiting-approval", sourceKind: "tracker", ...extra });

describe("SplitApproval", () => {
  it("zeigt Begründung, Kontext und je Teil Titel, Umfang, Abhängigkeiten, Ziel und Abnahme", async () => {
    await show(createElement(SplitApproval, { split: pending(), t: tDe }));
    expect(one("split-reason")?.textContent).toBe("Zu groß für einen PR");
    expect(one("split-shared-context")?.textContent).toBe("Gemeinsamer Hintergrund");
    const parts = all("split-part");
    expect(parts).toHaveLength(3);
    expect(parts[0]?.querySelector('[data-testid="split-part-title"]')?.textContent).toBe("core: Basis");
    expect(parts[0]?.querySelector('[data-testid="split-part-scope"]')?.textContent).toBe("Nur Kern");
    expect(parts[0]?.querySelector('[data-testid="split-part-deps"]')?.textContent).toBe("keine Abhängigkeit");
    expect(parts[1]?.querySelector('[data-testid="split-part-deps"]')?.textContent).toBe("nach Teil 1");
    expect(parts[2]?.querySelector('[data-testid="split-part-deps"]')?.textContent).toBe("nach Teil 1, 2");
    expect(parts[0]?.querySelector('[data-testid="split-part-goal"]')?.textContent).toBe("Basis bauen");
    expect(parts[0]?.querySelector('[data-testid="split-part-acceptance"]')?.textContent).toBe("Tests grün");
    expect(parts[0]?.textContent).toContain("src/a.ts");
    expect(parts[2]?.querySelector('[data-testid="split-part-scope"]')).toBeNull();
    expect(one("split-notice")?.textContent).toMatch(/kein Bau und kein Pull Request/);
  });
  it("Fremdtext wird nur als Text gerendert, nie als HTML", async () => {
    await show(createElement(SplitApproval, { split: pending(), t: tDe }));
    const title = all("split-part-title")[1] as HTMLElement;
    expect(title.textContent).toBe("web: <b>Anzeige</b>");
    expect(title.querySelector("b")).toBeNull();
  });
});

describe("PlanCard mit Zerlegung", () => {
  it("zeigt die Teile statt der Schritte; Freigeben und Ablehnen bleiben", async () => {
    await show(card({ pendingSplit: pending() }));
    expect(one("split-approval")).not.toBeNull();
    expect(host.textContent).not.toContain("Teil 1: core");
    expect(one("approve-plan")).not.toBeNull();
    expect(one("reject-plan")).not.toBeNull();
  });
  it("Plan ohne Zerlegung bleibt unverändert (Schritte, keine Teile-Liste)", async () => {
    await show(card());
    expect(one("split-approval")).toBeNull();
    expect(host.textContent).toContain("Teil 1: core");
  });
  it("Zerlegung eines anderen Plans wird nicht gezeigt", async () => {
    await show(card({ pendingSplit: pending({ planId: "anderer" }) }));
    expect(one("split-approval")).toBeNull();
  });
});

describe("SplitProgressPanel", () => {
  it("Zähler, Balken, Status je Teil und Links (Aufgabe vor Ticket, nur http(s))", async () => {
    await show(createElement(SplitProgressPanel, { split: view(), t: tDe }));
    expect(one("split-counter")?.textContent).toBe("1 von 5 erledigt");
    expect(host.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("20");
    expect(one("split-summary")?.textContent).toContain("1 erledigt, 1 in Arbeit, 3 offen");
    const rows = all("split-progress-part");
    expect(rows.map((r) => r.getAttribute("data-group"))).toEqual(["done", "active", "open", "problem", "open"]);
    expect(rows[0]?.querySelector("a")?.getAttribute("href")).toBe("/tasks/t100");
    // übernommen fehlt: Link auf das Ticket
    expect(rows[2]?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/w/issues/102");
    expect(rows[2]?.textContent).toContain("angelegt, noch nicht übernommen");
    // Problem ist nicht erledigt; unsichere Adresse wird nicht zum Link, die Aufgabe bleibt verlinkt
    expect(rows[3]?.textContent).toContain("Problem");
    expect(rows[3]?.querySelector("a")?.getAttribute("href")).toBe("/tasks/t103");
    // noch nicht angelegt: kein Link
    expect(rows[4]?.querySelector("a")).toBeNull();
    expect(rows[4]?.textContent).toContain("noch nicht angelegt");
    expect(rows[1]?.textContent).toContain("nach Teil 1");
  });
  it("Fehler beim Anlegen wird gemeldet, ohne Fehler und unvollständig steht der Hinweis „werden angelegt“", async () => {
    await show(createElement(SplitProgressPanel, { split: view({ complete: false, error: "API kaputt" }), t: tDe }));
    expect(one("split-error")?.textContent).toContain("API kaputt");
    expect(one("split-incomplete")).toBeNull();
    await show(createElement(SplitProgressPanel, { split: view({ complete: false }), t: tDe }));
    expect(one("split-incomplete")?.textContent).toMatch(/werden angelegt/);
    expect(one("split-error")).toBeNull();
    await show(createElement(SplitProgressPanel, { split: view(), t: tDe }));
    expect(one("split-incomplete")).toBeNull();
  });
  it("Ticket-Adresse ohne Aufgabe: unsicheres Schema wird nicht verlinkt", async () => {
    const v = view();
    v.parts = [{ index: 1, title: "a", dependsOn: [], externalId: "x#1", url: "javascript:alert(1)" }];
    await show(createElement(SplitProgressPanel, { split: { ...v, progress: { total: 1, done: 0, active: 0, open: 1, problem: 0 } }, t: tDe }));
    expect(host.querySelector("a")).toBeNull();
  });
});
