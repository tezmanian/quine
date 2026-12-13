import { describe, expect, it } from "vitest";
import { apiCostText, groupNeedsYou, hiddenCount, isQuiet, kindBoardHref, isShrinking, legacyBoardRedirect, taskHref, ticketOf, workerLoad } from "@/lib/cockpit";
import type { CockpitNeedsYou, CockpitView } from "@/lib/types";
import { tDe } from "./helpers/i18n";

const item = (kind: CockpitNeedsYou["kind"], id: string): CockpitNeedsYou => ({ kind, taskId: id, projectId: "p", title: id, source: { kind: "chat" }, since: "2026-12-11T10:00:00Z" });
const empty = { items: [], total: 0 };
const view = (over: Partial<CockpitView> = {}): CockpitView => ({
  generatedAt: "2026-12-11T12:00:00Z",
  timeZone: "UTC",
  todaySince: "2026-12-11T00:00:00Z",
  needsYou: empty,
  running: empty,
  next: empty,
  recentlyMerged: empty,
  today: { merged: 0, failed: 0, apiCost: { costUsd: 0, runs: 0, incomplete: false } },
  workers: { slots: 0, busy: 0, reachable: 0, total: 0 },
  ...over,
});
const params = (q: string) => new URLSearchParams(q);

describe("Cockpit-Hilfen", () => {
  it("gruppiert in fester Reihenfolge und lässt leere Gruppen weg", () => {
    const g = groupNeedsYou([item("abandoned", "a"), item("approval", "b"), item("approval", "c")]);
    expect(g.map((x) => [x.kind, x.items.map((i) => i.taskId)])).toEqual([["approval", ["b", "c"]], ["abandoned", ["a"]]]);
    expect(groupNeedsYou([])).toEqual([]);
  });

  it("Links auf Aufgabe und Board", () => {
    expect(taskHref("t1")).toBe("/tasks/t1");
    expect(kindBoardHref("approval")).toBe("/board?status=awaiting-approval");
    expect(kindBoardHref("abandoned", "p1")).toBe("/board?project=p1&status=failed");
  });

  it("Ticketnummer nur bei Tracker-Aufgaben", () => {
    expect(ticketOf({ source: { kind: "chat" } })).toBeUndefined();
    expect(ticketOf({ source: { kind: "tracker", externalId: "acme/x#84" } })).toBe("#84");
  });

  it("alte Board-Adressen leiten nach /board weiter, das Projekt allein nicht", () => {
    expect(legacyBoardRedirect(params(""))).toBeUndefined();
    expect(legacyBoardRedirect(params("project=p1"))).toBeUndefined();
    expect(legacyBoardRedirect(params("status=done"))).toBe("/board?status=done");
    expect(legacyBoardRedirect(params("project=p1&q=a+b&filter=blocked&x=1"))).toBe("/board?project=p1&q=a+b&filter=blocked");
  });

  it("API-Preis: ohne Läufe „—“, unvollständig mit Marker, nie 0 vorgetäuscht", () => {
    expect(apiCostText({ costUsd: 0, runs: 0, incomplete: false }, "de")).toBe("—");
    expect(apiCostText({ costUsd: 1.5, runs: 2, incomplete: false }, "en")).toBe("$1.50");
    expect(apiCostText({ costUsd: 1.5, runs: 2, incomplete: true }, "en")).toBe("$1.50+");
  });

  it("Worker-Auslastung in Prozent, ohne Plätze 0", () => {
    expect(workerLoad({ slots: 0, busy: 0 })).toBe(0);
    expect(workerLoad({ slots: 4, busy: 1 })).toBe(25);
    expect(workerLoad({ slots: 2, busy: 5 })).toBe(100);
  });

  it("Cockpit-Text: Plätze, bei Überbelegung mit Hinweis „wird abgebaut“", () => {
    const text = (busy: number, slots: number) => tDe(isShrinking(busy, slots) ? "cockpit.stats.workersBusyShrinking" : "cockpit.stats.workersBusy", { busy, slots });
    expect(text(2, 3)).toBe("2 von 3 Plätzen");
    expect(text(3, 3)).toBe("3 von 3 Plätzen");
    expect(text(3, 2)).toBe("3 von 2 Plätzen (wird abgebaut)");
  });

  it("leere Bereiche: ruhig; sonst nicht; verborgene Einträge", () => {
    expect(isQuiet(view())).toBe(true);
    expect(isQuiet(view({ next: { items: [], total: 3 } }))).toBe(false);
    expect(hiddenCount({ items: [1, 2], total: 5 })).toBe(3);
    expect(hiddenCount(empty)).toBe(0);
  });

  it("Texte vorhanden", () => {
    expect(tDe("cockpit.needsYou.title")).toBe("Braucht dich");
    expect(tDe("nav.cockpit")).toBe("Cockpit");
  });
});
