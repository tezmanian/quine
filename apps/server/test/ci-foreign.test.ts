import { describe, expect, it } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { allOutside, changedPackages, classify, greenOnMain, packageOfPath, packagesOfRun, parsePackageDirs, type FailedRun } from "../src/ci-foreign.js";

const dirs = parsePackageDirs("apps/*, packages/*, plugins/*");
const run = (id: number, name: string, conclusion?: CheckRun["conclusion"]): CheckRun => ({ id: String(id), name, status: conclusion ? "completed" : "in_progress", ...(conclusion ? { conclusion } : {}) });
const failed = (name: string, packages?: string[]): FailedRun => ({ name, packages: packages ? new Set(packages) : undefined });

describe("Pfad → Paket", () => {
  it("ordnet Dateien unter einer Paketwurzel zu", () => {
    expect(packageOfPath("apps/server/src/a.ts", dirs)).toBe("apps/server");
    expect(packageOfPath("./packages/plugin-sdk/src/index.ts", dirs)).toBe("packages/plugin-sdk");
    expect(packageOfPath("plugins/scm-github/x", dirs)).toBe("plugins/scm-github");
  });
  it("Dateien außerhalb eines Pakets oder auf der Ebene der Wurzel gehören keinem", () => {
    expect(packageOfPath("package.json", dirs)).toBeUndefined();
    expect(packageOfPath("apps/README.md", dirs)).toBeUndefined();
    expect(packageOfPath(".github/workflows/ci.yml", dirs)).toBeUndefined();
  });
  it("parst die Einstellung (Komma, Zeilen, Schrägstrich am Ende, ..)", () => {
    expect(parsePackageDirs("apps/*,\n packages/*/ , ../x/*")).toEqual(["apps/*", "packages/*"]);
  });
  it("geänderte Pakete: Dokumentation im Wurzelordner zählt nicht, andere Wurzeldateien machen alles eigen", () => {
    expect(changedPackages(["apps/web/a.ts", "SPEC.md"], dirs)).toEqual({ packages: new Set(["apps/web"]), unmapped: [] });
    expect(changedPackages(["pnpm-lock.yaml"], dirs).unmapped).toEqual(["pnpm-lock.yaml"]);
  });
});

describe("roter Lauf → Pakete", () => {
  it("aus Pfaden in Name und Log", () => {
    expect(packagesOfRun("test (apps/server)", "", dirs)).toEqual(new Set(["apps/server"]));
    expect(packagesOfRun("ci", "FAIL packages/worker/test/a.test.ts\n at apps/web/src/x.ts:3", dirs)).toEqual(new Set(["packages/worker", "apps/web"]));
  });
  it("aus pnpm --filter", () => {
    // der Ordner ist nicht bekannt: jede Paketwurzel mit diesem Namen kommt in Frage (konservativ)
    expect(packagesOfRun("ci", "> pnpm --filter @quine/server test", dirs)).toEqual(new Set(["apps/server", "packages/server", "plugins/server"]));
    expect(packagesOfRun("ci", "pnpm --filter=web typecheck", dirs)?.has("apps/web")).toBe(true);
  });
  it("nichts erkennbar → undefined", () => {
    expect(packagesOfRun("build", "FAIL test/login.test.ts", dirs)).toBeUndefined();
  });
});

describe("Entscheidung", () => {
  const changed = changedPackages(["apps/web/a.ts"], dirs);
  const main = [run(1, "test-server", "success"), run(2, "test-web", "success")];
  it("alles fremd und auf main grün → foreign", () => {
    expect(classify([failed("test-server", ["apps/server"])], changed, main)).toBe("foreign");
  });
  it("teilweise eigen → own", () => {
    expect(classify([failed("test-server", ["apps/server"]), failed("test-web", ["apps/web"])], changed, main)).toBe("own");
    expect(allOutside([failed("t", ["apps/server", "apps/web"])], changed)).toBe(false);
  });
  it("unbekanntes Paket → own", () => {
    expect(classify([failed("test-server")], changed, main)).toBe("own");
  });
  it("auf main rot, fehlend, laufend oder unbekannt → own", () => {
    const f = [failed("test-server", ["apps/server"])];
    expect(classify(f, changed, [run(1, "test-server", "failure")])).toBe("own");
    expect(classify(f, changed, [])).toBe("own");
    expect(classify(f, changed, [run(1, "test-server")])).toBe("own");
    expect(classify(f, changed, undefined)).toBe("own");
  });
  it("auf main zählt der neueste Lauf je Name", () => {
    expect(greenOnMain(["a"], [run(9, "a", "failure"), run(10, "a", "success")])).toBe(true);
    expect(greenOnMain(["a"], [run(9, "a", "success"), run(10, "a", "failure")])).toBe(false);
  });
  it("Änderung außerhalb der Pakete (Lockfile) → own", () => {
    expect(classify([failed("t", ["apps/server"])], changedPackages(["pnpm-lock.yaml"], dirs), [run(1, "t", "success")])).toBe("own");
  });
  it("keine roten Läufe → own", () => {
    expect(classify([], changed, main)).toBe("own");
  });
});
