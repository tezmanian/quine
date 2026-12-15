import { describe, expect, it } from "vitest";
import { tDe, tEn } from "./helpers/i18n";
import { isSplitParent, partDependencyLabel, partDependencyLabels, partGroup, splitChipText, splitPercent, splitProgressText } from "@/lib/task-split";
import type { SplitProgress, SplitView } from "@/lib/types";

const progress = (over: Partial<SplitProgress> = {}): SplitProgress => ({ total: 5, done: 2, active: 1, open: 2, problem: 0, ...over });
const split = (over: Partial<SplitProgress> = {}): SplitView => ({ planId: "p-1", approvedBy: "ada", approvedAt: "2026-12-13T10:00:00Z", parts: [], progress: progress(over), complete: true });

describe("Zerlegung: Texte", () => {
  it("Chip: „2/5 Teile“ (de) bzw. „2/5 parts“ (en); ohne Zerlegung nichts", () => {
    expect(splitChipText(tDe, split())).toBe("2/5 Teile");
    expect(splitChipText(tEn, split())).toBe("2/5 parts");
    expect(splitChipText(tDe, undefined)).toBeUndefined();
    expect(splitChipText(tDe, split({ total: 0, done: 0, open: 0, active: 0 }))).toBeUndefined();
  });
  it("Fortschrittstext nennt erledigt, in Arbeit, offen; Probleme zusätzlich", () => {
    expect(splitProgressText(tDe, progress())).toBe("2 erledigt, 1 in Arbeit, 2 offen");
    expect(splitProgressText(tDe, progress({ open: 2, problem: 1 }))).toBe("2 erledigt, 1 in Arbeit, 2 offen (1 davon abgebrochen oder fehlgeschlagen)");
    expect(splitProgressText(tEn, progress())).toBe("2 done, 1 in progress, 2 open");
  });
  it("Prozent: gerundet, begrenzt, 0 ohne Teile", () => {
    expect(splitPercent({ done: 1, total: 3 })).toBe(33);
    expect(splitPercent({ done: 5, total: 5 })).toBe(100);
    expect(splitPercent({ done: 7, total: 5 })).toBe(100);
    expect(splitPercent({ done: 0, total: 0 })).toBe(0);
  });
  it("Abhängigkeiten: „nach Teil 1, 3“, sortiert; keine Abhängigkeit = nichts", () => {
    expect(partDependencyLabel(tDe, [3, 1])).toBe("nach Teil 1, 3");
    expect(partDependencyLabel(tEn, [2])).toBe("after part 2");
    expect(partDependencyLabel(tDe, [])).toBeUndefined();
    expect(partDependencyLabels(tDe, [{ dependsOn: [] }, { dependsOn: [1] }])).toEqual([undefined, "nach Teil 1"]);
  });
});

describe("Zerlegung: Statusgruppen", () => {
  it("erledigt, in Arbeit, offen", () => {
    expect(partGroup("done")).toBe("done");
    for (const s of ["planning", "awaiting-approval", "approved", "queued", "running", "in-review"]) expect(partGroup(s)).toBe("active");
    for (const s of ["new", "triage", "waiting-for-info"]) expect(partGroup(s)).toBe("open");
  });
  it("abgebrochen, abgelehnt, fehlgeschlagen sind Problem, nie erledigt", () => {
    for (const s of ["cancelled", "rejected", "failed"]) expect(partGroup(s)).toBe("problem");
  });
  it("Teil ohne angelegtes bzw. übernommenes Ticket (kein Status) ist offen", () => {
    expect(partGroup(undefined)).toBe("open");
  });
  it("isSplitParent leitet „zerlegt“ aus split ab", () => {
    expect(isSplitParent({ split: split() })).toBe(true);
    expect(isSplitParent({})).toBe(false);
  });
});
