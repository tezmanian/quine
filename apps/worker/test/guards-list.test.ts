import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error reines JS-Skript ohne Typen
import { groupByPackage, parseGuardList } from "../../../scripts/test-guards.mjs";

const ROOT = join(import.meta.dirname, "../../..");
const entries: string[] = parseGuardList(readFileSync(join(ROOT, "scripts/guards.txt"), "utf8"));

describe("Wächter-Liste (scripts/guards.txt)", () => {
  it("nennt nur existierende Testdateien unter test/ eines Pakets", () => {
    expect(entries.length).toBeGreaterThan(0);
    for (const e of entries) {
      expect(existsSync(join(ROOT, e)), e).toBe(true);
      expect(e).toMatch(/^apps\/[^/]+\/test\/.+\.test\.ts$/);
    }
  });

  it("ist eindeutig und alphabetisch", () => {
    expect(new Set(entries).size).toBe(entries.length);
    expect(entries).toEqual([...entries].sort());
  });

  it("enthält die Pflicht-Wächter", () => {
    for (const n of ["ui-actions", "export", "startup", "settings-format-mirror", "settings-i18n", "i18n-messages", "messages-areas"]) {
      expect(entries.some((e) => e.endsWith(`/${n}.test.ts`)), n).toBe(true);
    }
  });

  it("das Skript steht im Wurzel-package.json", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts["test:guards"]).toBe("node scripts/test-guards.mjs");
    expect(existsSync(join(ROOT, "scripts/test-guards.mjs"))).toBe(true);
  });
});

describe("Parsing und Gruppierung", () => {
  it("überspringt Kommentare und Leerzeilen", () => {
    expect(parseGuardList("# x\n\n  a/b.ts  \r\nc.ts\n")).toEqual(["a/b.ts", "c.ts"]);
  });

  it("gruppiert nach Paket mit paketrelativen Pfaden", () => {
    const g = groupByPackage(["apps/server/test/a.test.ts", "apps/web/test/b.test.ts", "apps/server/test/c.test.ts"]) as Map<string, string[]>;
    expect([...g.entries()]).toEqual([["apps/server", ["test/a.test.ts", "test/c.test.ts"]], ["apps/web", ["test/b.test.ts"]]]);
  });

  it("lehnt Einträge ohne Paketordner ab", () => {
    expect(() => groupByPackage(["x.test.ts"])).toThrow();
  });
});
