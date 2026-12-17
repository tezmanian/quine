import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LIMITS, SKILL_NAME, SKILLS_DIR } from "../src/skills.js";

// Die Skills dieses Repos (`.claude/skills/<name>/SKILL.md`) lesen die Läufe von Quine selbst aus dem Standard-Branch.
// Ein kaputter Skill fällt sonst erst im Lauf auf (übersprungen mit Hinweis im Live-Log).
const ROOT = join(import.meta.dirname, "../../..");
const DIR = join(ROOT, SKILLS_DIR);
const names = existsSync(DIR) ? readdirSync(DIR).filter((n) => statSync(join(DIR, n)).isDirectory()) : [];

/** Frontmatter zwischen den ersten beiden `---`-Zeilen als einfache `schlüssel: wert`-Paare */
function frontmatter(text: string): Record<string, string> | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return undefined;
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (kv) out[kv[1]!] = kv[2]!.trim();
  }
  return out;
}

describe("Skills des Repos (.claude/skills)", () => {
  it("es gibt die Skills für Review und Planung", () => {
    expect(names).toEqual(expect.arrayContaining(["quine-planning", "quine-review"]));
  });

  it.each(names)("%s: gültiger Name, Frontmatter mit name und description, innerhalb der Grenzen", (name) => {
    expect(name).toMatch(SKILL_NAME);
    const file = join(DIR, name, "SKILL.md");
    expect(existsSync(file), "SKILL.md fehlt").toBe(true);
    const text = readFileSync(file, "utf8");
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(LIMITS.maxFileBytes);
    const fm = frontmatter(text);
    expect(fm, "Frontmatter fehlt").toBeDefined();
    expect(fm!.name).toBe(name);
    expect((fm!.description ?? "").length).toBeGreaterThan(20);
    expect(text.split("\n").slice(4).join("\n").trim().length).toBeGreaterThan(0);
  });
});

describe("frontmatter", () => {
  it("liest einfache Paare und erkennt fehlendes Frontmatter", () => {
    expect(frontmatter("---\nname: a\ndescription: b c\n---\n# x\n")).toEqual({ name: "a", description: "b c" });
    expect(frontmatter("# kein Frontmatter\n")).toBeUndefined();
  });
});
