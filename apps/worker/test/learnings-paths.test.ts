import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { globMatches, parseLearnings } from "../src/learnings.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function trackedFiles(): string[] | undefined {
  try {
    return execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\n").filter((f) => f !== "");
  } catch {
    return undefined; // kein Git-Repo (z. B. Tarball)
  }
}

describe("Wächter: Pfadbereiche in .quine/learnings.md", () => {
  it("jede Regel mit Pfad nutzt nur unterstützte Syntax und passt auf mindestens eine getrackte Datei", () => {
    const files = trackedFiles();
    if (files === undefined || files.length === 0) return;
    const rules = parseLearnings(readFileSync(join(root, ".quine", "learnings.md"), "utf8"));
    const problems: string[] = [];
    for (const r of rules) {
      if (r.glob === undefined) continue;
      if (/[{}[\]]/.test(r.glob)) problems.push(`${r.id}: Pfad "${r.glob}" enthält nicht unterstützte Klammern`);
      else if (!files.some((f) => globMatches(r.glob as string, f))) problems.push(`${r.id}: Pfad "${r.glob}" passt auf keine Datei`);
    }
    expect(problems).toEqual([]);
  });
});
