import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const app = (p: string): string => resolve(import.meta.dirname, "../src/app", p);

describe("Schriften", () => {
  it("kommen über next/font/local, nie über next/font/google", () => {
    const fonts = readFileSync(app("fonts.ts"), "utf8");
    expect(fonts).toContain('from "next/font/local"');
    for (const file of ["fonts.ts", "layout.tsx", "(app)/layout.tsx"]) expect(readFileSync(app(file), "utf8")).not.toContain("next/font/google");
    expect(readFileSync(app("globals.css"), "utf8")).not.toContain("fonts.googleapis.com");
  });

  it("die Dateien liegen im Repo, sind echte woff2-Dateien und haben ihre OFL-Lizenz", () => {
    for (const name of ["inter-latin-wght.woff2", "jetbrains-mono-latin-wght.woff2"]) {
      const path = app(`fonts/${name}`);
      expect(statSync(path).size).toBeGreaterThan(10_000);
      expect(readFileSync(path).subarray(0, 4).toString("latin1")).toBe("wOF2");
    }
    for (const name of ["Inter-OFL.txt", "JetBrainsMono-OFL.txt"]) {
      expect(existsSync(app(`fonts/${name}`))).toBe(true);
      expect(readFileSync(app(`fonts/${name}`), "utf8")).toContain("SIL Open Font License");
    }
  });

  it("das Wurzel-Layout setzt die Schrift-Variablen", () => {
    const root = readFileSync(app("layout.tsx"), "utf8");
    expect(root).toContain("inter.variable");
    expect(root).toContain("jetbrainsMono.variable");
  });
});
