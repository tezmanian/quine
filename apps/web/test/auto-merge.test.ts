import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { blockerText, safeLink } from "@/lib/auto-merge";
import { sectionsFor } from "@/lib/settings-form";
import type { SettingDef } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";

vi.mock("@/i18n/server", async () => {
  const { tDe: t } = await import("./helpers/i18n");
  return { getT: async () => ({ t, format: {} }) };
});

const { AutoMergeHint, MainRedBanner } = await import("@/components/auto-merge-hint");
const html = async (node: Promise<unknown>): Promise<string> => renderToStaticMarkup((await node) as never);

/** Alle Codes des Servers (BLOCKER_CODES) stehen in beiden Sprachen */
const serverSource = readFileSync(resolve(__dirname, "../../server/src/auto-merge.ts"), "utf8");
const CODES = [...(serverSource.match(/BLOCKER_CODES = \[([^\]]*)\]/)?.[1] ?? "").matchAll(/"([a-z-]+)"/g)].map((m) => m[1] as string);

describe("Auto-Merge in der Web-UI (Entscheidung 0030)", () => {
  it("jeder Grund des Servers hat einen deutschen und einen englischen Text", () => {
    expect(CODES.length).toBeGreaterThan(15);
    for (const lang of ["de", "en"]) {
      const file = JSON.parse(readFileSync(resolve(__dirname, `../src/messages/${lang}/autoMerge.json`), "utf8")) as { autoMerge: { blocker: Record<string, string> } };
      expect(CODES.filter((c) => !file.autoMerge.blocker[c]), lang).toEqual([]);
      expect(Object.keys(file.autoMerge.blocker).filter((c) => !CODES.includes(c)), lang).toEqual([]);
    }
  });

  it("blockerText: übersetzt bekannte Codes, sonst der Text des Servers", () => {
    expect(blockerText(tDe, { code: "ci-pending", text: "x" })).toBe("Die CI läuft noch.");
    expect(blockerText(tEn, { code: "ci-pending", text: "x" })).toBe("CI is still running.");
    expect(blockerText(tDe, { code: "neu", text: "Text des Servers" })).toBe("Text des Servers");
  });

  it("Hinweis auf der Aufgabenseite: nur mit Grund", async () => {
    expect(await html(AutoMergeHint({ blocker: undefined }))).toBe("");
    const out = await html(AutoMergeHint({ blocker: { code: "review-missing", text: "x" } }));
    expect(out).toContain('data-testid="auto-merge-hint"');
    expect(out).toContain("Der Review-Agent hat den aktuellen Commit noch nicht geprüft.");
  });

  it("Banner „main rot“: Titel, Läufe, nur http(s)-Links", async () => {
    expect(await html(MainRedBanner({ alert: undefined }))).toBe("");
    const out = await html(MainRedBanner({ alert: { taskId: "t", prNumber: 12, mergeSha: "f".repeat(40), at: "2026-12-10T10:00:00Z", runs: [{ name: "tests", url: "https://ci.example/1" }, { name: "lint", url: "javascript:alert(1)" }] } }));
    expect(out).toContain("main ist nach Auto-Merge von #12 rot");
    expect(out).toContain('href="https://ci.example/1"');
    expect(out).toContain("lint");
    expect(out).not.toContain("javascript:");
    expect(safeLink(undefined)).toBeUndefined();
    expect(out).not.toContain("main-red-rerun-note");
  });

  it("Banner „main rot“ nennt den Grund, warum der Rerun ausblieb", async () => {
    const out = await html(MainRedBanner({ alert: { taskId: "t", prNumber: 12, mergeSha: "f".repeat(40), at: "2026-12-10T10:00:00Z", runs: [], rerunNote: "Rerun nicht möglich: 403 Forbidden" } }));
    expect(out).toContain("main-red-rerun-note");
    expect(out).toContain("Rerun nicht möglich: 403 Forbidden");
  });

  it("Abschnitt „Mergen“ erscheint im Projektformular mit allen drei Einstellungen (Listenfeld mehrzeilig)", () => {
    const base = { scope: "project", section: "merge", description: "d" } as const;
    const registry = [
      { ...base, key: "merge.auto", type: "bool", default: false, label: "Automatisch mergen" },
      { ...base, key: "merge.maxPerDay", type: "int", min: 0, max: 50, default: 10, unit: "count", label: "Merges" },
      { ...base, key: "merge.alwaysHuman", type: "string", maxLength: 4000, multiline: true, default: "AGENTS.md", label: "Immer Mensch" },
    ] as unknown as SettingDef[];
    const sections = sectionsFor({ registry, sections: [{ id: "merge", title: "Mergen", description: "x" }] }, "project", tDe);
    expect(sections.map((s) => s.id)).toEqual(["merge"]);
    expect(sections[0]?.title).toBe("Mergen");
    expect(sections[0]?.fields.map((f) => f.key)).toEqual(["merge.auto", "merge.maxPerDay", "merge.alwaysHuman"]);
    expect(sections[0]?.fields[2]).toMatchObject({ type: "string", multiline: true });
    expect(sectionsFor({ registry, sections: [{ id: "merge", title: "Mergen", description: "x" }] }, "project", tEn)[0]?.title).toBe("Merging");
  });
});
