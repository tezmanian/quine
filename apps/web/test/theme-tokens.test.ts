import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "src");
const CSS = readFileSync(join(SRC, "app", "globals.css"), "utf8");

/** Eigene Token-Familien; Standard-Tailwind-Farben und Größen (text-xs, border-b …) bleiben außen vor. */
const FAMILIES = [
  "accent",
  "background",
  "border",
  "card",
  "chip",
  "destructive",
  "foreground",
  "input",
  "muted",
  "popover",
  "primary",
  "ring",
  "secondary",
  "sidebar",
  "status",
];
const PREFIXES = ["bg", "text", "border", "ring", "outline", "divide", "fill", "stroke", "from", "via", "to", "placeholder", "caret", "accent", "shadow"];

const defined = (): Set<string> => new Set([...CSS.matchAll(/--color-([a-z0-9-]+)\s*:/g)].map((m) => m[1] as string));

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : /\.tsx?$/.test(f) ? [p] : [];
  });

const isFamilyToken = (name: string): boolean => FAMILIES.some((f) => name === f || name.startsWith(`${f}-`));

describe("Theme-Farbtokens", () => {
  it("jedes benutzte Token einer eigenen Familie ist in globals.css definiert", () => {
    const re = new RegExp(`(?<![\\w-])(?:[a-z0-9-]+:)*(?:${PREFIXES.join("|")})-([a-z][a-z0-9-]*)(?:/\\d+)?(?![\\w-])`, "g");
    const defs = defined();
    const missing = new Map<string, Set<string>>();
    for (const file of files(SRC)) {
      for (const m of readFileSync(file, "utf8").matchAll(re)) {
        const name = m[1] as string;
        if (!isFamilyToken(name) || defs.has(name)) continue;
        // Größen/Richtungen der Familie border (border-b, border-t …) und Ring-Breiten sind keine Farben
        if (/^(b|t|l|r|x|y|s|e|solid|dashed|dotted|none|collapse|separate|spacing)$/.test(name)) continue;
        if (!missing.has(name)) missing.set(name, new Set());
        missing.get(name)?.add(file.slice(SRC.length + 1));
      }
    }
    const lines = [...missing].map(([n, f]) => `${n}: ${[...f].join(", ")}`);
    expect(lines, `Nicht definierte Farbtokens:\n${lines.join("\n")}`).toEqual([]);
  });

  it("Popover ist deckend definiert", () => {
    const defs = defined();
    expect(defs.has("popover")).toBe(true);
    expect(defs.has("popover-foreground")).toBe(true);
    expect(CSS).toMatch(/:root\s*{[^}]*--popover:\s*#[0-9a-f]{6}\s*;/);
    expect(CSS).toMatch(/:root\s*{[^}]*--popover-foreground:\s*#[0-9a-f]{6}\s*;/);
  });
});
