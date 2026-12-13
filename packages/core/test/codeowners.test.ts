import { describe, expect, it } from "vitest";
import { MAX_CODEOWNERS_BYTES, matchesPattern, ownersOf, ownersOfFiles, parseCodeowners, summarizeRules } from "../src/index.js";

const refs = (text: string, path: string): string[] => ownersOf(parseCodeowners(text).rules, path).owners.map((o) => o.ref);

describe("parseCodeowners", () => {
  it("überspringt Kommentare und Leerzeilen, liest Muster und Besitzer", () => {
    const { rules, notices } = parseCodeowners("# Kommentar\n\n*.ts @alice @org/team # Ende\ndocs/ bob@example.com\n/tools/\n");
    expect(notices).toEqual([]);
    expect(rules.map((r) => r.pattern)).toEqual(["*.ts", "docs/", "/tools/"]);
    expect(rules[0]?.owners).toEqual([{ ref: "alice", kind: "user" }, { ref: "org/team", kind: "team" }]);
    expect(rules[1]?.owners).toEqual([{ ref: "bob@example.com", kind: "email" }]);
    expect(rules[2]?.owners).toEqual([]);
    expect(rules[0]?.line).toBe(3);
  });

  it("überspringt ungültige Zeilen mit Hinweis", () => {
    const { rules, notices } = parseCodeowners("*.ts alice\n!x.md @a\n[ab].md @a\n*.md @ok\n");
    expect(rules.map((r) => r.pattern)).toEqual(["*.md"]);
    expect(notices).toHaveLength(3);
    expect(notices[0]).toContain("Zeile 1");
  });

  it("ignoriert zu große Dateien und kappt die Regelzahl", () => {
    const big = parseCodeowners(`* @a\n${"#".repeat(MAX_CODEOWNERS_BYTES)}`);
    expect(big.rules).toEqual([]);
    expect(big.notices[0]).toContain("ignoriert");
    const many = parseCodeowners(Array.from({ length: 6000 }, (_, i) => `f${i} @a`).join("\n").slice(0, 60_000));
    expect(many.rules.length).toBeLessThanOrEqual(5000);
  });
});

describe("Zuordnung", () => {
  it("letzte passende Regel gewinnt", () => {
    const text = "* @everyone\n/docs/ @docs\n/docs/api/ @api\n";
    expect(refs(text, "README.md")).toEqual(["everyone"]);
    expect(refs(text, "docs/a.md")).toEqual(["docs"]);
    expect(refs(text, "docs/api/x.md")).toEqual(["api"]);
    expect(refs("/docs/api/ @api\n* @everyone\n", "docs/api/x.md")).toEqual(["everyone"]);
  });

  it("Muster ohne Besitzer hebt frühere Regeln auf", () => {
    expect(refs("* @a\n/vendor/\n", "vendor/x.js")).toEqual([]);
    expect(ownersOf(parseCodeowners("* @a\n/vendor/\n").rules, "vendor/x.js").rule?.pattern).toBe("/vendor/");
  });

  it("Wurzel-Anker, Tiefe, Verzeichnis, .github und docs", () => {
    expect(matchesPattern("/a.md", "a.md")).toBe(true);
    expect(matchesPattern("/a.md", "x/a.md")).toBe(false);
    expect(matchesPattern("a.md", "x/y/a.md")).toBe(true);
    expect(matchesPattern("docs/", "a/docs/x.md")).toBe(true);
    expect(matchesPattern("docs/", "docs")).toBe(false);
    expect(matchesPattern("/docs/", "a/docs/x.md")).toBe(false);
    expect(matchesPattern("docs/*", "docs/a.md")).toBe(true);
    expect(matchesPattern("docs/*", "docs/sub/a.md")).toBe(false); // wie bei GitHub nur direkt in docs/
    expect(matchesPattern("/.github/", ".github/workflows/ci.yml")).toBe(true);
    expect(matchesPattern("/.github/workflows/", ".github/CODEOWNERS")).toBe(false);
  });

  it("Platzhalter * ** ? und Escapes", () => {
    expect(matchesPattern("*.ts", "src/a.ts")).toBe(true);
    expect(matchesPattern("*.ts", "src/a.tsx")).toBe(false);
    expect(matchesPattern("/src/*.ts", "src/deep/a.ts")).toBe(false);
    expect(matchesPattern("/src/**/a.ts", "src/a.ts")).toBe(true);
    expect(matchesPattern("/src/**/a.ts", "src/x/y/a.ts")).toBe(true);
    expect(matchesPattern("**/logs", "a/b/logs/x")).toBe(true);
    expect(matchesPattern("/src/**", "src/x/y")).toBe(true);
    expect(matchesPattern("/src/**", "src")).toBe(false);
    expect(matchesPattern("a?.md", "ab.md")).toBe(true);
    expect(matchesPattern("a?.md", "a.md")).toBe(false);
    expect(matchesPattern("\\#x.md", "#x.md")).toBe(true);
    expect(matchesPattern("A.md", "a.md")).toBe(false);
  });

  it("Teams und Logins bleiben getrennt", () => {
    const owners = ownersOf(parseCodeowners("* @org/core @Bob").rules, "x").owners;
    expect(owners.map((o) => o.kind)).toEqual(["team", "user"]);
  });

  it("gruppiert Dateien nach Bereich", () => {
    const { rules } = parseCodeowners("* @a\n/docs/ @b\n/x/ \n");
    const areas = ownersOfFiles(rules, ["src/a.ts", "docs/1.md", "docs/2.md", "x/y"]);
    expect(areas).toEqual([
      { area: "*", files: ["src/a.ts"], owners: [{ ref: "a", kind: "user" }] },
      { area: "/docs/", files: ["docs/1.md", "docs/2.md"], owners: [{ ref: "b", kind: "user" }] },
    ]);
  });

  it("fasst Regeln für Prompts zusammen", () => {
    const { rules } = parseCodeowners("* @a\n/docs/ @b @org/t\n/x/\n");
    expect(summarizeRules(rules)).toBe("* -> @a\n/docs/ -> @b @org/t\n/x/ -> (nobody)");
    expect(summarizeRules(rules, 1)).toContain("... and 2 more rules");
  });
});
