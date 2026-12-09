import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LOCALES } from "@/i18n/locales";
import { flatten } from "@/i18n/messages";

const dir = join(import.meta.dirname, "../src/messages");
const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
const load = (file: string): Record<string, string> => flatten(JSON.parse(readFileSync(join(dir, file), "utf8")));
const de = load("de.json");
const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] as string).sort();
const PLURAL = /^(.*)_(zero|one|two|few|many|other)$/;

describe("Sprachdateien", () => {
  it("jede Datei ist in locales.ts eingetragen und umgekehrt", () => {
    expect(files.map((f) => f.replace(/\.json$/, "")).sort()).toEqual([...LOCALES].sort());
  });

  for (const file of files.filter((f) => f !== "de.json")) {
    describe(file, () => {
      const other = load(file);
      it("hat genau dieselben Schlüssel wie de.json", () => {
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
        const code = file.replace(/\.json$/, "");
        const categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories;
        const bases = new Set(Object.keys(other).flatMap((k) => PLURAL.exec(k)?.[1] ?? []));
        for (const base of bases) for (const c of categories) expect(other[`${base}_${c}`], `${base}_${c}`).toBeTypeOf("string");
      });

      it("hat keine leeren Texte", () => {
        for (const [key, text] of Object.entries(other)) expect(text.trim(), key).not.toBe("");
      });
    });
  }

  it("de.json hat die Mehrzahlformen von Deutsch", () => {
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
    for (const key of wanted) for (const code of LOCALES) expect(load(`${code}.json`)[key], `${code}: ${key}`).toBeTypeOf("string");
  });

  it("im Quelltext benutzte feste Schlüssel t(\"…\") gibt es in de.json", () => {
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
