import { describe, expect, it } from "vitest";
import { ciOverall, countFindings, headsOf, orderFiles, parseDiff, placeFindings, summarize } from "@/lib/changes";
import type { ChangesFile, ChangesFinding } from "@/lib/types";

const PATCH = ["@@ -1,3 +1,4 @@", " eins", "-zwei", "+zwei neu", "+drei", " vier", "@@ -20 +21 @@", "-x", "+y", "\\ No newline at end of file"].join("\n");
const f = (over: Partial<ChangesFinding> = {}): ChangesFinding => ({ severity: "minor", file: "a.ts", reason: "r", stale: false, ...over });
const file = (path: string, findings: ChangesFinding[] = []): ChangesFile => ({ path, status: "modified", additions: 1, deletions: 1, findings });

describe("parseDiff", () => {
  it("nummeriert alte und neue Zeilen je Hunk", () => {
    const { lines, cut } = parseDiff(PATCH);
    expect(cut).toBe(false);
    expect(lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
      ["hunk", undefined, undefined],
      ["ctx", 1, 1],
      ["del", 2, undefined],
      ["add", undefined, 2],
      ["add", undefined, 3],
      ["ctx", 3, 4],
      ["hunk", undefined, undefined],
      ["del", 20, undefined],
      ["add", undefined, 21],
      ["note", undefined, undefined],
    ]);
    expect(lines[2]?.text).toBe("zwei");
  });

  it("kürzt nach Zeilen und lange Zeilen; HTML bleibt Text", () => {
    const many = `@@ -0,0 +1,10 @@\n${"+<script>alert(1)</script>\n".repeat(10)}`;
    const out = parseDiff(many, 4);
    expect(out.lines).toHaveLength(4);
    expect(out.cut).toBe(true);
    expect(out.lines[1]?.text).toBe("<script>alert(1)</script>");
    expect(parseDiff(`@@ -0,0 +1 @@\n+${"x".repeat(5000)}`).lines[1]?.text.length).toBeLessThan(2100);
  });
});

describe("placeFindings", () => {
  const { lines } = parseDiff(PATCH);
  it("hängt Befunde an die Zeile der neuen Fassung, wichtige zuerst", () => {
    const placed = placeFindings(lines, [f({ line: 3, reason: "gering" }), f({ line: 3, severity: "important", reason: "wichtig" })]);
    expect([...placed.byLine.keys()]).toEqual([4]);
    expect(placed.byLine.get(4)?.map((x) => x.reason)).toEqual(["wichtig", "gering"]);
  });
  it("ohne Zeile: Dateiebene; Zeile außerhalb des Diffs und veraltete Befunde: außerhalb", () => {
    const placed = placeFindings(lines, [f({ reason: "datei" }), f({ line: 99, reason: "weit weg" }), f({ line: 2, stale: true, reason: "alt" }), f({ line: 2, reason: "ok" })]);
    expect(placed.fileLevel.map((x) => x.reason)).toEqual(["datei"]);
    expect(placed.outside.map((x) => x.reason).sort()).toEqual(["alt", "weit weg"]);
    expect(placed.byLine.get(3)?.map((x) => x.reason)).toEqual(["ok"]);
  });
  it("gelöschte Zeilen tragen keine Befunde", () => {
    expect(placeFindings(lines, [f({ line: 20 })]).outside).toHaveLength(1);
  });
});

describe("Ordnung und Zusammenfassung", () => {
  it("Dateien mit wichtigen Befunden zuerst, dann geringe, dann der Rest nach Pfad", () => {
    const files = [file("c.ts"), file("b.ts", [f()]), file("a.ts"), file("z.ts", [f({ severity: "important" })])];
    expect(orderFiles(files).map((x) => x.path)).toEqual(["z.ts", "b.ts", "a.ts", "c.ts"]);
  });
  it("zählt Befunde, Zeilen und Dateien (auch allgemeine Befunde)", () => {
    const repo = { files: [file("a.ts", [f({ severity: "important" })]), file("b.ts")], general: [f()] };
    expect(summarize(repo)).toEqual({ files: 2, additions: 2, deletions: 2, findings: { important: 1, minor: 1 } });
    expect(countFindings([])).toEqual({ important: 0, minor: 0 });
  });
  it("Gesamtzustand der CI: rot vor laufend vor grün", () => {
    const run = (status: "completed" | "in_progress", conclusion?: string) => ({ id: "1", name: "x", status, ...(conclusion === undefined ? {} : { conclusion }) });
    expect(ciOverall([])).toBeUndefined();
    expect(ciOverall([run("completed", "success"), run("completed", "skipped")])).toBe("passed");
    expect(ciOverall([run("completed", "success"), run("in_progress")])).toBe("running");
    expect(ciOverall([run("in_progress"), run("completed", "failure")])).toBe("failed");
  });
  it("Köpfe je Repo für das Mergen", () => {
    expect(headsOf([{ repoId: "p", headSha: "abc" }, { repoId: "q" }])).toEqual({ p: "abc" });
  });
});
