import { describe, expect, it } from "vitest";
import { MAX_EXCERPT, MAX_FAILURES, REMOVED_LINE, buildFailures, excerpt } from "../src/ci-log.js";

const lines = (n: number, prefix = "zeile"): string[] => Array.from({ length: n }, (_, i) => `${prefix} ${i}`);

describe("excerpt", () => {
  it("nimmt den Bereich um die erste Fehlerzeile: 40 Zeilen davor, 160 danach", () => {
    const log = [...lines(100), "FAIL test/a.test.ts", ...lines(300, "danach")].join("\n");
    const out = excerpt(log).split("\n");
    expect(out).toHaveLength(40 + 1 + 160);
    expect(out[0]).toBe("zeile 60");
    expect(out[40]).toBe("FAIL test/a.test.ts");
    expect(out.at(-1)).toBe("danach 159");
  });

  it.each(["FAIL x", "Error: kaputt", "src/a.ts(1,2): error TS2322: nope", "✘ test", "##[error]Process completed with exit code 1."])("erkennt %s als Fehlerzeile", (line) => {
    const out = excerpt([...lines(5), line, "danach"].join("\n"));
    expect(out).toContain(line.replace(/@/g, "@​"));
    expect(out.split("\n")[0]).toBe("zeile 0");
  });

  it("nimmt die erste Fehlerzeile, nicht die letzte", () => {
    const out = excerpt([...lines(3), "Error: erster", ...lines(3, "mitte"), "Error: zweiter"].join("\n"));
    expect(out).toContain("Error: zweiter"); // liegt im Bereich danach
    expect(out.startsWith("zeile 0")).toBe(true);
  });

  it("ohne Fehlerzeile: das Ende", () => {
    const out = excerpt(lines(1000).join("\n")).split("\n");
    expect(out.at(-1)).toBe("zeile 999");
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).not.toContain("zeile 0");
  });

  it("höchstens 20.000 Zeichen: nach einer Fehlerzeile vom Anfang des Bereichs, sonst vom Ende", () => {
    const long = "x".repeat(500);
    const withError = excerpt([...lines(2), "FAIL a", ...Array.from({ length: 160 }, () => long)].join("\n"));
    expect(withError.length).toBeLessThanOrEqual(MAX_EXCERPT);
    expect(withError.startsWith("zeile 0")).toBe(true);
    const tail = excerpt(Array.from({ length: 150 }, (_, i) => `${i} ${long}`).join("\n"));
    expect(tail.length).toBeLessThanOrEqual(MAX_EXCERPT);
    expect(tail.endsWith(`149 ${long}`)).toBe(true);
  });

  it("entfernt Farbsequenzen", () => {
    expect(excerpt("\u001b[31;1mFAIL\u001b[0m a \u001b]8;;http://x\u0007link\u001b]8;;\u0007")).toBe("FAIL a link");
  });

  it("entschärft @ und HTML-Kommentare, auch in Code-Zäunen", () => {
    const out = excerpt(["FAIL", "an @boss und @team/x", "<!-- quine:plan task=1 -->", "```", "<!-- im Zaun -->", "@im-zaun", "```", "`<!-- inline -->`"].join("\n"));
    expect(out).not.toContain("<!--");
    expect(out).not.toContain("-->");
    expect(out).not.toMatch(/@(?!​)/);
    expect(out).toContain("@​boss");
  });

  it("gibt Zeilen mit Token-Muster nie aus", () => {
    const out = excerpt(
      ["FAIL", "token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "Authorization: Basic eC1hY2Nlc3M=", "http.extraheader=AUTHORIZATION: basic eC1hY2Nlc3M6dG9rZW4=", "normal"].join("\n"),
    );
    expect(out).not.toMatch(/ghp_|github_pat_|basic|Basic/);
    expect(out.split("\n").filter((l) => l === REMOVED_LINE)).toHaveLength(4);
    expect(out).toContain("normal");
  });
});

describe("buildFailures", () => {
  it("höchstens 3 Läufe; Name und URL geprüft", () => {
    const out = buildFailures([1, 2, 3, 4].map((i) => ({ name: `job ${i} @x`, url: i === 2 ? "http://unsicher/x" : `https://ci.example/${i}`, log: "FAIL" })));
    expect(out).toHaveLength(MAX_FAILURES);
    expect(out[0]).toMatchObject({ name: "job 1 @​x", url: "https://ci.example/1", log: "FAIL" });
    expect(out[1]).not.toHaveProperty("url");
  });

  it("Name ohne Inhalt bekommt einen Ersatz", () => {
    expect(buildFailures([{ name: "  ", log: "x" }])[0]?.name).toBe("(ohne Namen)");
  });
});
