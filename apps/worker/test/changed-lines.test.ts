import { describe, expect, it } from "vitest";
import {
  followUpSinceSha,
  MAX_CHANGED_FILES,
  MAX_CHANGED_RANGES,
  parseChangedLines,
} from "../src/changed-lines.js";

const diff = (...parts: string[]): string => parts.join("\n") + "\n";
const file = (path: string, ...hunks: string[]): string => diff(`diff --git a/${path} b/${path}`, "index 111..222 100644", `--- a/${path}`, `+++ b/${path}`, ...hunks);

describe("parseChangedLines", () => {
  it("Hunks der neuen Seite: geänderte Zeilen je Datei, Einzelzeile ohne Zähler", () => {
    const out = parseChangedLines(file("src/a.ts", "@@ -3,2 +3,4 @@ fn", "+x", "@@ -20 +22 @@", "-a", "+b"));
    expect(out).toEqual({ "src/a.ts": [[3, 6], [22, 22]] });
  });

  it("verschobener Code: eine Einfügung weiter oben verschiebt unveränderte Zeilen, sie zählen nicht als geändert", () => {
    // 5 Zeilen oben eingefügt: die alte Zeile 10 steht jetzt in Zeile 15, nur 1-5 sind geändert
    const out = parseChangedLines(file("src/a.ts", "@@ -0,0 +1,5 @@", "+a", "+b", "+c", "+d", "+e"));
    expect(out).toEqual({ "src/a.ts": [[1, 5]] });
    const ranges = out?.["src/a.ts"] ?? [];
    expect(ranges.some(([from, to]) => 15 >= from && 15 <= to)).toBe(false);
  });

  it("Umbenennung: zählt unter dem neuen Pfad", () => {
    const out = parseChangedLines(diff("diff --git a/old.ts b/new.ts", "similarity index 90%", "rename from old.ts", "rename to new.ts", "--- a/old.ts", "+++ b/new.ts", "@@ -4 +4 @@", "-x", "+y"));
    expect(out).toEqual({ "new.ts": [[4, 4]] });
  });

  it("gelöschte Datei: Eintrag mit leerer Liste (zählt als geändert)", () => {
    const out = parseChangedLines(diff("diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "--- a/gone.ts", "+++ /dev/null", "@@ -1,3 +0,0 @@", "-a", "-b", "-c"));
    expect(out).toEqual({ "gone.ts": [] });
  });

  it("binäre Änderung: Eintrag mit leerer Liste; Moduswechsel ohne Hunks bleibt ohne Eintrag", () => {
    const out = parseChangedLines(
      diff("diff --git a/img/a b.png b/img/a b.png", "index 1..2 100644", "Binary files a/img/a b.png and b/img/a b.png differ", "diff --git a/run.sh b/run.sh", "old mode 100644", "new mode 100755"),
    );
    expect(out).toEqual({ "img/a b.png": [] });
  });

  it("Mix aus gelöschter, geänderter und umbenannter Datei (--no-renames: Löschung plus Neuanlage)", () => {
    const out = parseChangedLines(
      diff(
        "diff --git a/gone.ts b/gone.ts", "deleted file mode 100644", "--- a/gone.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-a",
        "diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", "@@ -2 +2 @@", "-x", "+y",
        "diff --git a/old.ts b/old.ts", "deleted file mode 100644", "--- a/old.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-z",
        "diff --git a/new.ts b/new.ts", "new file mode 100644", "--- /dev/null", "+++ b/new.ts", "@@ -0,0 +1 @@", "+z",
      ),
    );
    expect(out).toEqual({ "gone.ts": [], "src/a.ts": [[2, 2]], "old.ts": [], "new.ts": [[1, 1]] });
  });

  it("reiner Löschhunk (Zählung 0): die Stelle der Löschung gilt als berührt", () => {
    expect(parseChangedLines(file("src/a.ts", "@@ -7,2 +6,0 @@", "-a", "-b"))).toEqual({ "src/a.ts": [[6, 6]] });
    expect(parseChangedLines(file("src/a.ts", "@@ -1,2 +0,0 @@", "-a", "-b"))).toEqual({ "src/a.ts": [[1, 1]] });
  });

  it("benachbarte und überlappende Bereiche werden zusammengefasst, Pfade mit Anführungszeichen gelesen", () => {
    const out = parseChangedLines(file("a b.ts", "@@ -1 +1,2 @@", "@@ -5 +3,2 @@").replace("+++ b/a b.ts", '+++ "b/a b.ts"'));
    expect(out).toEqual({ "a b.ts": [[1, 4]] });
  });

  it("leere Ausgabe: keine Dateien; zu viele Dateien: Angabe entfällt; zu viele Bereiche: ein Bereich", () => {
    expect(parseChangedLines("")).toEqual({});
    const many = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => file(`f${i}.ts`, "@@ -1 +1 @@")).join("");
    expect(parseChangedLines(many)).toBeUndefined();
    const hunks = Array.from({ length: MAX_CHANGED_RANGES + 1 }, (_, i) => `@@ -${i * 10 + 1} +${i * 10 + 1} @@`);
    const out = parseChangedLines(file("big.ts", ...hunks));
    expect(out?.["big.ts"]).toEqual([[1, MAX_CHANGED_RANGES * 10 + 1]]);
  });
});

describe("followUpSinceSha (wann eine Folgerunde die geänderten Zeilen liest)", () => {
  const sha = "a".repeat(40);
  it("Folgerunde mit gültigem Commit: der Commit", () => {
    expect(followUpSinceSha({ followUp: { round: "follow-up", sinceSha: sha } })).toBe(sha);
    expect(followUpSinceSha({ followUp: { round: "follow-up", sinceSha: "abc1234" } })).toBe("abc1234");
  });
  it("erste Runde, kein followUp (full) oder kein Review: nichts", () => {
    expect(followUpSinceSha({ followUp: { round: "first" } })).toBeUndefined();
    expect(followUpSinceSha({})).toBeUndefined();
    expect(followUpSinceSha(undefined)).toBeUndefined();
  });
  it("PR-Gruppe (members): nichts, auch mit gültigem Commit", () => {
    expect(followUpSinceSha({ followUp: { round: "follow-up", sinceSha: sha }, members: [{ repoId: "web", headSha: sha, base: "main" }] })).toBeUndefined();
    expect(followUpSinceSha({ followUp: { round: "follow-up", sinceSha: sha }, members: [] })).toBe(sha);
  });
  it("kein gültiger Commit-Hash (geht als Argument an git): nichts", () => {
    for (const bad of ["", "HEAD~1", "abc12", "g".repeat(40), "a".repeat(65), `${sha} --output=/tmp/x`, "--all"]) {
      expect(followUpSinceSha({ followUp: { round: "follow-up", sinceSha: bad } }), bad).toBeUndefined();
    }
  });
});
