import { describe, expect, it } from "vitest";
import type { CheckRun } from "@quine/plugin-sdk";
import { allOutside, changedPackages, classify, greenOnMain, packageOfPath, packagesOfRun, parsePackageDirs, relevantLines, type FailedRun } from "../src/ci-foreign.js";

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

describe("roter Lauf → Pakete bei echten Logs (ANSI, Zeitstempel, pnpm -r)", () => {
  const ts = "2026-12-11T01:02:03.4567890Z ";
  const E = "\u001b";
  const log = [
    `${ts}${E}[36;1mpnpm -r test${E}[0m`,
    `${ts}${E}[2mapps/server${E}[22m test$ vitest run`,
    `${ts}apps/server test:  ${E}[32m✓${E}[39m test/a.test.ts (12 tests) 40ms`,
    `${ts}apps/web test:  ✓ test/b.test.ts (3 tests) 10ms`,
    `${ts}apps/worker test:  ${E}[31m${E}[1mFAIL${E}[22m${E}[39m  test/checks.test.ts > Abbruch`,
    `${ts}apps/worker test: AssertionError: expected 0 to be 1`,
    `${ts}apps/worker test: Test Files  1 failed | 11 passed (12)`,
    `${ts}${E}[31m ELIFECYCLE ${E}[39m Command failed with exit code 1.`,
  ].join("\n");

  it("Farbcodes und Zeitstempel machen aus \"apps/worker\" nicht \"2mapps/worker\"", () => {
    expect(packagesOfRun("check", `${ts}${E}[2mapps/worker${E}[22m test: FAIL x`, dirs)).toEqual(new Set(["apps/worker"]));
    expect(relevantLines(`${ts}${E}[1mhallo${E}[0m`)).toBe("hallo");
  });
  it("nur das rote Paket zählt, nicht die grünen Präfixzeilen anderer Pakete", () => {
    expect(packagesOfRun("check", log, dirs)).toEqual(new Set(["apps/worker"]));
  });
  it("absolute Pfade in Fehlerzeilen", () => {
    expect(packagesOfRun("check", "Error: boom\n    at Object.<anonymous> (/home/runner/work/quine/quine/apps/web/src/a.ts:3:1)", dirs)).toEqual(new Set(["apps/web"]));
  });
  it("Zeilen ohne Präfix bleiben unverändert (auch ohne Fehlermuster)", () => {
    expect(packagesOfRun("ci", "FAIL packages/worker/test/a.test.ts\n at apps/web/src/x.ts:3", dirs)).toEqual(new Set(["packages/worker", "apps/web"]));
  });
  it("realistisch: rotes Paket außerhalb des PR → fremd, im PR → eigen", () => {
    const found = packagesOfRun("check", log, dirs);
    const run = { name: "check", packages: found };
    const main = [{ id: "9", name: "check", status: "completed" as const, conclusion: "success" as const }];
    expect(classify([run], changedPackages(["apps/web/a.ts"], dirs), main)).toBe("foreign");
    expect(classify([run], changedPackages(["apps/worker/a.ts"], dirs), main)).toBe("own");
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
