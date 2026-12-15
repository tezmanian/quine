import { describe, expect, it, vi } from "vitest";
import type { Logger, ScmProvider } from "@quine/plugin-sdk";
import { MAX_TESTS_PER_RUN, cleanTestName, failedTestNames, flakyNamesFor } from "../src/flaky-names.js";

const log = (): Logger & { warn: ReturnType<typeof vi.fn> } => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const scmWith = (fn: (id: string) => Promise<unknown[]>): ScmProvider => ({ getCheckAnnotations: async (_r: string, id: string) => fn(id) }) as unknown as ScmProvider;
const fail = (title: string | undefined, level = "failure") => ({ ...(title === undefined ? {} : { title }), message: "m", level });
const runs = [{ id: "1", name: "e2e" }, { id: "2", name: "check" }];
const REPO = "https://example.test/acme/widgets";

describe("failedTestNames", () => {
  it("nimmt die Titel von Playwright und vitest als Testnamen", async () => {
    const scm = scmWith(async (id) => (id === "1" ? [fail("e2e/smoke.spec.ts:234 › Worker: Panel")] : [fail("test/pull-requests.test.ts › Neustart nach Pull Request")]));
    expect(await failedTestNames(scm, REPO, runs, log())).toEqual({ e2e: ["e2e/smoke.spec.ts:234 › Worker: Panel"], check: ["test/pull-requests.test.ts › Neustart nach Pull Request"] });
  });

  it("erkennt vitest (' > ') und Playwright mit Spalte und Projektpräfix", async () => {
    const scm = scmWith(async (id) => (id === "1" ? [fail("[chromium] › e2e/a.spec.ts:5:3 › Palette: suchen"), fail("e2e/b.spec.ts:7:1 › Zwei")] : [fail("test/x.test.ts > Suite > Test eins")]));
    expect(await failedTestNames(scm, REPO, runs, log())).toEqual({ e2e: ["[chromium] › e2e/a.spec.ts:5:3 › Palette: suchen", "e2e/b.spec.ts:7:1 › Zwei"], check: ["test/x.test.ts > Suite > Test eins"] });
  });

  it("lehnt Titel ohne Dateiendung ab", async () => {
    const scm = scmWith(async () => [fail("Run pnpm test > failed"), fail("build › lint"), fail("[x] › npm install › boom")]);
    expect(await failedTestNames(scm, REPO, runs, log())).toEqual({});
  });

  it("Meldungen ohne Testtitel zählen nicht (Workflow-Befehle, Einrichtung): der Lauf fehlt in der Zuordnung", async () => {
    const scm = scmWith(async () => [fail(undefined), fail("Process completed with exit code 1"), fail("E: Failed to fetch https://packages.microsoft.com 403"), fail("e2e/a.spec.ts › warn", "warning")]);
    expect(await failedTestNames(scm, REPO, runs, log())).toEqual({});
  });

  it("begrenzt die Namen je Lauf, entfernt doppelte, kürzt und neutralisiert", async () => {
    const many = Array.from({ length: 50 }, (_, i) => fail(`a.spec.ts:${i} › Test ${i}`));
    const fake = ["gh", "p_", "B".repeat(24)].join("");
    const scm = scmWith(async (id) => (id === "1" ? [...many, fail("a.spec.ts:0 › Test 0")] : [fail(`b.test.ts › lang\n${"x".repeat(500)} ${fake}\u0007`)]));
    const out = await failedTestNames(scm, REPO, runs, log());
    expect(out["e2e"]).toHaveLength(MAX_TESTS_PER_RUN);
    const name = out["check"]?.[0] ?? "";
    expect(name.length).toBeLessThanOrEqual(200);
    expect(name).not.toMatch(/[\n\u0007]/);
    const redacted = cleanTestName(`t.test.ts › ${fake} ende`);
    expect(redacted).not.toContain(fake);
  });

  it("Fehler bei einem Lauf: Rückfall nur für diesen, eine Warnung", async () => {
    const l = log();
    const scm = scmWith(async (id) => {
      if (id === "1") throw new Error("HTTP 403");
      return [fail("x.test.ts › ok")];
    });
    expect(await failedTestNames(scm, REPO, runs, l)).toEqual({ check: ["x.test.ts › ok"] });
    expect(l.warn).toHaveBeenCalledTimes(1);
  });

  it("Plugin ohne getCheckAnnotations: leere Zuordnung", async () => {
    expect(await failedTestNames({} as ScmProvider, REPO, runs, log())).toEqual({});
  });
});

describe("flakyNamesFor", () => {
  it("Tests des Laufs, sonst der Name des Laufs", () => {
    expect(flakyNamesFor(["e2e", "check"], { e2e: ["a › b"] })).toEqual(["a › b", "check"]);
    expect(flakyNamesFor(["e2e"], undefined)).toEqual(["e2e"]);
  });
});
