import { describe, expect, it } from "vitest";
import { DEFAULT_ALWAYS_HUMAN } from "../src/settings.js";
import { globToRegExp, matchesAny, parseGlobs } from "../src/glob.js";

const hit = (patterns: string, path: string): boolean => matchesAny(parseGlobs(patterns).map(globToRegExp), path);

describe("Glob für merge.alwaysHuman", () => {
  it("parseGlobs: eine Zeile je Muster, leere Zeilen und Kommentare entfallen", () => {
    expect(parseGlobs("a/**\r\n\n  b.md  \n# nichts\n")).toEqual(["a/**", "b.md"]);
  });

  it.each([
    ["deploy/**", "deploy/a", true],
    ["deploy/**", "deploy/a/b/c.yml", true],
    ["deploy/**", "deploy", false],
    ["deploy/**", "deployment/a", false],
    ["deploy/**", "x/deploy/a", false],
    ["AGENTS.md", "AGENTS.md", true],
    ["AGENTS.md", "agents.md", true],
    ["AGENTS.md", "docs/AGENTS.md", false],
    ["AGENTS.md", "AGENTS.md.bak", false],
    ["**/AGENTS.md", "AGENTS.md", true],
    ["**/AGENTS.md", "a/b/AGENTS.md", true],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["**/*.md", "docs/a/README.md", true],
    ["src/?.ts", "src/a.ts", true],
    ["src/?.ts", "src/ab.ts", false],
    ["a.b", "axb", false],
    ["src/(x)+/[y].ts", "src/(x)+/[y].ts", true],
    [".github/**", "./.github/workflows/ci.yml", true],
    [".github/**", "//.github//workflows/ci.yml", true],
    ["src/**", "src/../deploy/x", true], // `..` im Pfad: im Zweifel immer ein Mensch
  ])("Muster %s auf %s: %s", (pattern, path, expected) => {
    expect(hit(pattern, path)).toBe(expected);
  });

  it("der Standard schützt SDK, CI, Entscheidungen, Agent-Regeln, .quine und deploy", () => {
    for (const path of ["packages/plugin-sdk/src/index.ts", ".github/workflows/ci.yml", "docs/decisions/0030-auto-merge.md", "AGENTS.md", "CLAUDE.md", ".quine/prompts/reviewer.md", "deploy/compose.yml"]) {
      expect(hit(DEFAULT_ALWAYS_HUMAN, path), path).toBe(true);
    }
    for (const path of ["apps/server/src/a.ts", "README.md", "docs/betrieb.md"]) expect(hit(DEFAULT_ALWAYS_HUMAN, path), path).toBe(false);
  });

  it("leere Liste: nichts ist geschützt", () => {
    expect(hit("", "AGENTS.md")).toBe(false);
  });
});
