import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, normalize } from "node:path";
import { describe, expect, it } from "vitest";

// SPEC.md und ARCHITECTURE.md sind Inhaltsverzeichnisse; der Inhalt steht in einer Datei je Thema (AGENTS.md, „Qualität“).
const ROOT = join(import.meta.dirname, "../../..");
const INDEXES = [
  { index: "SPEC.md", dir: "docs/spec" },
  { index: "ARCHITECTURE.md", dir: "docs/architecture" },
] as const;

const LINK = /^- \[[^\]]+\]\(([^)]+)\)$/;

/** Links der Liste unter `## <name>` bis zur nächsten Überschrift */
function listUnder(text: string, name: string): string[] {
  const lines = text.split("\n");
  const start = lines.indexOf(`## ${name}`);
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("#")) break;
    const m = LINK.exec(line);
    if (m) out.push(m[1]!);
  }
  return out;
}

/** Relative Links einer Datei (ohne Code-Blöcke und Code-Spannen, ohne http/mailto/Anker) */
function relativeLinks(text: string): string[] {
  const out: string[] = [];
  let inCode = false;
  for (const line of text.split("\n")) {
    if (line.startsWith("```")) inCode = !inCode;
    if (inCode) continue;
    for (const m of line.replace(/`[^`]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1]!.split("#")[0]!;
      if (target === "" || /^[a-z]+:/i.test(target)) continue;
      out.push(target);
    }
  }
  return out;
}

describe.each(INDEXES)("$index als Inhaltsverzeichnis von $dir", ({ index, dir }) => {
  const text = readFileSync(join(ROOT, index), "utf8");
  const fixed = listUnder(text, "Grundlagen");
  const topics = listUnder(text, "Themen");
  const files = readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".md"));

  it("hat Grundlagen und Themen", () => {
    expect(fixed.length).toBeGreaterThan(0);
    expect(topics.length).toBeGreaterThan(0);
  });

  it("verlinkt jede Datei des Verzeichnisses genau einmal und nur existierende Dateien", () => {
    const linked = [...fixed, ...topics];
    for (const l of linked) expect(l.startsWith(`${dir}/`), l).toBe(true);
    expect(new Set(linked).size, "doppelte Einträge").toBe(linked.length);
    const names = linked.map((l) => l.slice(dir.length + 1));
    expect([...names].sort(), "Dateien ohne Eintrag oder Einträge ohne Datei").toEqual([...files].sort());
  });

  it("führt die Themen alphabetisch nach Dateiname", () => {
    expect(topics).toEqual([...topics].sort());
  });

  it("enthält selbst keinen Inhalt mehr außer den Listen", () => {
    const headings = text.split("\n").filter((l) => /^##+ /.test(l));
    expect(headings).toEqual(["## Grundlagen", "## Themen"]);
  });

  it.each(files)("%s: Titel als erste Zeile, relative Links zeigen auf Dateien", (file) => {
    const body = readFileSync(join(ROOT, dir, file), "utf8");
    expect(body.startsWith("# ")).toBe(true);
    for (const target of relativeLinks(body)) {
      expect(existsSync(normalize(join(ROOT, dir, target))), `${file}: ${target}`).toBe(true);
    }
  });
});

describe("relativeLinks", () => {
  it("überspringt Code, externe Links und Anker", () => {
    const md = "a [x](../decisions/0001.md#y) `[t](url)` [h](https://e.org) [k](#anker)\n```\n[c](nope.md)\n```\n";
    expect(relativeLinks(md)).toEqual(["../decisions/0001.md"]);
  });
  it("listUnder liest nur die genannte Liste", () => {
    expect(listUnder("## A\n- [a](x/a.md)\n## B\n- [b](x/b.md)\n", "B")).toEqual(["x/b.md"]);
    expect(listUnder("## A\n", "C")).toEqual([]);
  });
});

