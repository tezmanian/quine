import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AREAS as DE } from "../src/messages/de";
import { AREAS as EN } from "../src/messages/en";

const dir = (lang: string) => fileURLToPath(new URL(`../src/messages/${lang}/`, import.meta.url));
const files = (lang: string) =>
  readdirSync(dir(lang))
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.slice(0, -".json".length))
    .sort();

describe("Bereichsdateien der Sprachkataloge", () => {
  for (const [lang, areas] of [["de", DE], ["en", EN]] as const) {
    it(`${lang}: jede Bereichsdatei steht in AREAS und umgekehrt`, () => {
      expect(Object.keys(areas).sort()).toEqual(files(lang));
    });
    it(`${lang}: AREAS ist alphabetisch sortiert (ein Eintrag je Zeile)`, () => {
      const keys = Object.keys(areas);
      expect(keys).toEqual([...keys].sort());
    });
  }
  it("de und en haben dieselben Bereiche", () => {
    expect(Object.keys(DE).sort()).toEqual(Object.keys(EN).sort());
  });
});
