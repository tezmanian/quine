import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCALES } from "@/i18n/locales";
import { flatten } from "@/i18n/messages";
import { findDuplicateKeys, mergeAreas } from "@/i18n/merge";
import baseline from "./fixtures/messages-baseline.json";
import deIndex from "@/messages/de";
import enIndex from "@/messages/en";

const dir = join(import.meta.dirname, "../src/messages");
/** Sprachen = Unterordner von `src/messages`. */
const langs = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const areaFiles = (code: string): string[] => readdirSync(join(dir, code)).filter((f) => f.endsWith(".json")).sort();
const readAreas = (code: string): Record<string, Record<string, unknown>> => Object.fromEntries(areaFiles(code).map((f) => [f, JSON.parse(readFileSync(join(dir, code, f), "utf8")) as Record<string, unknown>]));
/** Zusammengeführter, abgeflachter Katalog einer Sprache (aus den Dateien gelesen, wie `index.ts` ihn baut). */
const load = (code: string): Record<string, string> => flatten(mergeAreas(readAreas(code)) as Parameters<typeof flatten>[0]);
const de = load("de");
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();
const PLURAL = /^(.*)_(zero|one|two|few|many|other)$/;

describe("Sprachdateien", () => {
  it("jeder Sprachordner ist in locales.ts eingetragen und umgekehrt", () => {
    expect([...langs].sort()).toEqual([...LOCALES].sort());
  });

  it("de und en haben dieselben Bereichsdateien", () => {
    for (const code of langs) expect(areaFiles(code), code).toEqual(areaFiles("de"));
  });

  it("kein oberster Schlüssel steht in mehreren Dateien (je Sprache)", () => {
    for (const code of langs) expect(findDuplicateKeys(readAreas(code)), code).toEqual({});
  });

  it("findDuplicateKeys meldet doppelte Schlüssel mit den Dateinamen", () => {
    expect(findDuplicateKeys({ "a.json": { x: {}, y: {} }, "b.json": { y: {} } })).toEqual({ y: ["a.json", "b.json"] });
    expect(() => mergeAreas({ "a.json": { y: {} }, "b.json": { y: {} } })).toThrow(/y \(a.json, b.json\)/);
  });

  it("index.ts führt genau die Bereichsdateien zusammen (nichts vergessen)", () => {
    expect(flatten(deIndex as Parameters<typeof flatten>[0])).toEqual(load("de"));
    expect(flatten(enIndex as Parameters<typeof flatten>[0])).toEqual(load("en"));
  });

  for (const code of langs.filter((c) => c !== "de")) {
    describe(code, () => {
      const other = load(code);
      it("hat genau dieselben Schlüssel wie de", () => {
        const missing = Object.keys(de).filter((k) => !(k in other));
        const extra = Object.keys(other).filter((k) => !(k in de));
        expect({ missing, extra }).toEqual({ missing: [], extra: [] });
      });

      it("benutzt je Schlüssel dieselben Platzhalter", () => {
        for (const [key, text] of Object.entries(de)) {
          if (key in other) expect(placeholders(other[key] as string), key).toEqual(placeholders(text));
        }
      });

      it("hat alle Mehrzahlformen der Sprache", () => {
                const categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
        const bases = new Set(Object.keys(other).flatMap((k) => PLURAL.exec(k)?.[1] ?? []));
        for (const base of bases) for (const c of categories) expect(other[`${base}_${c}`], `${base}_${c}`).toBeTypeOf("string");
      });

      it("hat keine leeren Texte", () => {
        for (const [key, text] of Object.entries(other)) expect(text.trim(), key).not.toBe("");
      });
    });
  }

  it("de hat die Mehrzahlformen von Deutsch", () => {
    const categories = new Intl.PluralRules("de").resolvedOptions().pluralCategories;
    const bases = new Set(Object.keys(de).flatMap((k) => PLURAL.exec(k)?.[1] ?? []));
    for (const base of bases) for (const c of categories) expect(de[`${base}_${c}`], `${base}_${c}`).toBeTypeOf("string");
  });

  it("alle Status, Lauf-Status, Phasen, Stufen und Rollen haben einen Eintrag", async () => {
    const { TASK_STATUSES, RUN_STATUSES, PHASES, AUTOMATIONS } = await import("@/lib/status");
    const wanted = [
      ...TASK_STATUSES.map((s) => `status.${s}`),
      ...RUN_STATUSES.map((s) => `runStatus.${s}`),
      ...PHASES.map((s) => `phase.${s}`),
      ...AUTOMATIONS.map((s) => `automation.${s}`),
      ...["viewer", "member", "admin"].map((r) => `role.${r}`),
    ];
    for (const key of wanted) for (const code of LOCALES) expect(load(code)[key], `${code}: ${key}`).toBeTypeOf("string");
  });

  it("im Quelltext benutzte feste Schlüssel t(\"…\") gibt es im deutschen Katalog", () => {
    const src = join(import.meta.dirname, "../src");
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.tsx?$/.test(e.name) ? [join(d, e.name)] : []));
    const known = new Set(Object.keys(de).map((k) => k.replace(PLURAL, "$1")));
    const unknown: string[] = [];
    for (const file of walk(src)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/\b(?:t|tr)\(\s*"([a-zA-Z]+(?:\.[\w-]+)+)"/g)) if (!known.has(m[1] as string)) unknown.push(`${file}: ${m[1]}`);
    }
    expect(unknown).toEqual([]);
  });
});

/**
 * Migrationsnachweis: `fixtures/messages-baseline.json` ist der abgeflachte Katalog (de, en) VOR der Aufteilung in
 * Bereichsdateien (Stand c45de95^). Nur Testdaten, keine Laufzeitquelle. Verglichen wird als Teilmenge: neue
 * Schlüssel sind erlaubt. Wer einen Text bewusst ändert oder entfernt, trägt den Schlüssel hier ein (statt die
 * Fixture umzubauen), damit parallele PRs nicht an der Fixture kollidieren.
 */
/** Entscheidung 0036 B: Rahmen und Verlauf der Prompts stehen jetzt im Bearbeiten-Formular (agents.rolePart.frame.*, agents.history.*) */
const PROMPTS_MOVED = ["prompts.frame.title", "prompts.frame.planner", "prompts.frame.implementer", "prompts.frame.reviewer", "prompts.frame.plan-critic", "prompts.repo.title", "prompts.repo.hint", "prompts.history.line", "prompts.history.set", "prompts.history.reset"];
const INTENTIONAL_CHANGES: Record<string, string[]> = {
  // <sprache>: ["<schlüssel>", …] – mit Kommentar, warum
  de: ["status.waiting-for-info", "admin.users.help.role", "settings.fix_maxRuns.description", "flaky.description", ...PROMPTS_MOVED], // Wackler-Liste zählt einzelne Tests; Entscheidung 0034: „Wartet auf Angaben“ heißt jetzt „Rückfrage“; 0038: Rollenhilfe nennt Maintainer; fix.maxRuns nennt fix.freeCleanMerges
  en: ["status.waiting-for-info", "admin.users.help.role", "settings.fix_maxRuns.description", "flaky.description", ...PROMPTS_MOVED], // flaky list counts single tests; Entscheidung 0034: „Waiting for information“ heißt jetzt „Question“; 0038: role help mentions maintainer; fix.maxRuns mentions fix.freeCleanMerges
};
const baselineOf = baseline as Record<string, Record<string, string>>;

describe("Baseline vor der Aufteilung", () => {
  it("die Baseline ist nicht leer und in de und en gleich groß", () => {
    const n = Object.keys(baselineOf.de ?? {}).length;
    expect(n).toBeGreaterThan(0);
    expect(Object.keys(baselineOf.en ?? {}).length).toBe(n);
  });

  for (const code of ["de", "en"]) {
    it(`${code}: zusammengeführter Katalog enthält jeden Baseline-Schlüssel mit identischem Text`, () => {
      const now = load(code);
      const skip = new Set(INTENTIONAL_CHANGES[code]);
      const problems: string[] = [];
      for (const [key, text] of Object.entries(baselineOf[code] ?? {})) {
        if (skip.has(key)) continue;
        if (!(key in now)) problems.push(`fehlt: ${key}`);
        else if (now[key] !== text) problems.push(`geändert: ${key}`);
      }
      expect(problems).toEqual([]);
    });
  }
});

describe("palette.json", () => {
  const read = (code: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, code, "palette.json"), "utf8")) as Record<string, unknown>;
  it("de und en haben dieselben Schlüssel, oberster Schlüssel nur `palette` und in keiner anderen Datei", () => {
    const keys = (code: string) => Object.keys(flatten(read(code) as Parameters<typeof flatten>[0])).sort();
    expect(keys("en").map((k) => k.replace(/_(one|other)$/, ""))).toEqual(keys("de").map((k) => k.replace(/_(one|other)$/, "")));
    for (const code of langs) {
      expect(Object.keys(read(code))).toEqual(["palette"]);
      expect(findDuplicateKeys(readAreas(code))).toEqual({});
    }
  });
});

describe("repos.json", () => {
  const read = (code: string): Record<string, unknown> => JSON.parse(readFileSync(join(dir, code, "repos.json"), "utf8")) as Record<string, unknown>;
  it("de und en haben dieselben Schlüssel, oberster Schlüssel nur `repos` und in keiner anderen Datei", () => {
    const keys = (code: string) => Object.keys(flatten(read(code) as Parameters<typeof flatten>[0])).sort();
    expect(keys("en")).toEqual(keys("de"));
    for (const code of langs) {
      expect(Object.keys(read(code))).toEqual(["repos"]);
      expect(findDuplicateKeys(readAreas(code))).toEqual({});
    }
  });
});
