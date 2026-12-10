import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import de from "../src/messages/de.json";
import en from "../src/messages/en.json";

type Tree = { [k: string]: string | Tree };
const get = (tree: Tree, path: string): unknown => path.split(".").reduce<unknown>((n, k) => (n as Tree | undefined)?.[k], tree);
const keys = (tree: Tree, prefix = ""): string[] =>
  Object.entries(tree).flatMap(([k, v]) => (typeof v === "string" ? [`${prefix}${k}`] : keys(v, `${prefix}${k}.`)));

const source = readFileSync(resolve(import.meta.dirname, "../src/components/project-forms.tsx"), "utf8");
/** Jedes Feld mit Label: Name im Formular → Schlüssel des Hilfetexts. */
const FIELDS: Record<string, string> = {
  name: "projects.help.name",
  repoUrl: "projects.help.repoUrl",
  scmPlugin: "projects.help.scmPlugin",
  automation: "projects.help.automation",
  trackerPlugin: "projects.help.trackerPlugin",
  intakeLabel: "projects.help.intakeLabel",
  maxParallelRuns: "projects.parallelRunsHelp",
};

describe("Hilfetexte der Projektformulare", () => {
  for (const [lang, cat] of [["de", de], ["en", en]] as const) {
    it(`jedes Feld hat einen Hilfetext (${lang})`, () => {
      for (const key of Object.values(FIELDS)) {
        const text = get(cat as Tree, key);
        expect(typeof text === "string" && text.trim().length > 10, `${lang}: ${key}`).toBe(true);
      }
    });
  }

  it("de und en haben dieselben help-Schlüssel", () => {
    const pick = (c: Tree) => keys(c).filter((k) => /(^|\.)help\./.test(k) || k.endsWith("Help")).sort();
    expect(pick(en as Tree)).toEqual(pick(de as Tree));
  });

  it("Anlegen- und Bearbeiten-Formular binden Hilfetext und aria-describedby an jedes Feld", () => {
    for (const key of Object.values(FIELDS)) expect(source).toContain(`"${key}"`);
    expect(source.match(/<FieldHelp /g)?.length).toBe(12);
    expect(source.match(/aria-describedby=\{helpId\(/g)?.length).toBeGreaterThanOrEqual(11);
  });

  it("Parallele Läufe nennt worker.concurrency und das Minimum", () => {
    expect(de.projects.parallelRunsHelp).toContain("worker.concurrency");
    expect(de.projects.parallelRunsHelp).toMatch(/Pausierte Läufe zählen nicht/);
    expect(en.projects.parallelRunsHelp).toContain("worker.concurrency");
  });
});
