import { describe, expect, it } from "vitest";
import { MAX_DELTA_FILE_CHARS, MAX_HUNK_FILES, classifyDelta, deltaChanges, differingFiles, fetchOwnDiff, hunkHash, hunksOf, splitHunks } from "../src/review-delta.js";

const patch = (line: string, at = 1, ctx = "kontext") => `@@ -${at},2 +${at},3 @@\n ${ctx}\n+${line}\n ende`;
const file = (path: string, p: string | undefined, over: Record<string, unknown> = {}) => ({ path, status: "modified" as const, additions: 1, deletions: 0, ...(p === undefined ? {} : { patch: p }), ...over });
const diff = (files: ReturnType<typeof file>[], over: Record<string, unknown> = {}) => ({ headSha: "h", files, truncated: false, omittedFiles: 0, ...over });

describe("Hunks", () => {
  it("zerlegt einen Patch in Hunks", () => {
    expect(splitHunks(`${patch("a")}\n@@ -9 +10 @@\n-x\n+y`)).toHaveLength(2);
  });

  it("der Hash ignoriert Zeilennummern und Kontext, nicht die geänderten Zeilen", () => {
    const [a] = splitHunks(patch("neu", 1, "alt"));
    const [b] = splitHunks(patch("neu", 77, "ganz anderer Kontext"));
    const [c] = splitHunks(patch("anders"));
    expect(hunkHash(a!)).toBe(hunkHash(b!));
    expect(hunkHash(a!)).not.toBe(hunkHash(c!));
  });

  it("hunksOf: unzuverlässiger Diff (gekürzt, ohne Patch, Binärdatei, zu viele Dateien) ergibt undefined", () => {
    expect(hunksOf(diff([file("a", patch("x"))]))).toEqual({ a: [hunkHash(splitHunks(patch("x"))[0]!)] });
    expect(hunksOf(diff([file("a", patch("x"))], { truncated: true }))).toBeUndefined();
    expect(hunksOf(diff([file("a", patch("x"))], { omittedFiles: 2 }))).toBeUndefined();
    expect(hunksOf(diff([file("a", undefined)]))).toBeUndefined();
    expect(hunksOf(diff([file("a", patch("x"), { truncated: true })]))).toBeUndefined();
    expect(hunksOf(diff([file("a", patch("x"), { binary: true })]))).toBeUndefined();
    expect(hunksOf(diff(Array.from({ length: MAX_HUNK_FILES + 1 }, (_, i) => file(`f${i}`, patch("x")))))).toBeUndefined();
  });
});

describe("classifyDelta", () => {
  const base = hunksOf(diff([file("a.ts", patch("A")), file("b.ts", patch("B"))]))!;

  it("gleiche Hunks, nur verschoben: unchanged, auch wenn main dieselbe Datei änderte", () => {
    const now = hunksOf(diff([file("a.ts", patch("A", 50, "neuer Kontext")), file("b.ts", patch("B"))]))!;
    expect(classifyDelta(base, now, new Set(["a.ts"]))).toEqual({ kind: "unchanged" });
  });

  it("Abweichung nur in einer Datei, die auch main änderte: conflict-only", () => {
    const now = hunksOf(diff([file("a.ts", patch("A aufgelöst")), file("b.ts", patch("B"))]))!;
    expect(classifyDelta(base, now, new Set(["a.ts", "x.ts"]))).toEqual({ kind: "conflict-only", files: ["a.ts"] });
    expect(differingFiles(base, now)).toEqual(["a.ts"]);
  });

  it("eigener Code darüber hinaus geändert: full", () => {
    const now = hunksOf(diff([file("a.ts", patch("A aufgelöst")), file("b.ts", patch("B neu"))]))!;
    expect(classifyDelta(base, now, new Set(["a.ts"]))).toEqual({ kind: "full" });
    // dieselbe Datei geändert, aber main hat sie nicht berührt
    expect(classifyDelta(base, now, new Set(["b.ts", "a.ts"]))).toEqual({ kind: "conflict-only", files: ["a.ts", "b.ts"] });
  });

  it("neue Datei im Diff oder Datei weggefallen: neue Datei ist full, weggefallene (Seite des PR verloren) ist ein Delta", () => {
    const added = hunksOf(diff([file("a.ts", patch("A")), file("b.ts", patch("B")), file("c.ts", patch("C"))]))!;
    expect(classifyDelta(base, added, new Set(["c.ts"]))).toEqual({ kind: "full" });
    const removed = hunksOf(diff([file("a.ts", patch("A"))]))!;
    expect(classifyDelta(base, removed, new Set(["b.ts"]))).toEqual({ kind: "conflict-only", files: ["b.ts"] });
    expect(classifyDelta(base, removed, new Set())).toEqual({ kind: "full" });
  });

  it("fehlender Stand: full", () => {
    expect(classifyDelta(undefined, base, new Set(["a.ts"]))).toEqual({ kind: "full" });
    expect(classifyDelta(base, undefined, new Set(["a.ts"]))).toEqual({ kind: "full" });
  });
});

describe("deltaChanges", () => {
  it("liefert den Patch je abweichender Datei, gekürzt", () => {
    const big = patch("x".repeat(MAX_DELTA_FILE_CHARS * 2));
    const out = deltaChanges(diff([file("a.ts", patch("A")), file("b.ts", big)]), ["a.ts", "b.ts"]);
    expect(out[0]).toEqual({ file: "a.ts", patch: patch("A") });
    expect(out[1]?.patch.length).toBeLessThan(MAX_DELTA_FILE_CHARS + 50);
    expect(out[1]?.patch).toContain("gekürzt");
  });
});

describe("fetchOwnDiff", () => {
  const scm = (d: unknown) => ({ getPullRequestDiff: async () => d }) as never;
  it("Plugin ohne getPullRequestDiff: undefined", async () => {
    expect(await fetchOwnDiff({} as never, "u", 1)).toBeUndefined();
  });
  it("Kopf passt nicht oder Diff gekürzt: undefined; sonst Hunks", async () => {
    const d = diff([file("a", patch("x"))]);
    expect(await fetchOwnDiff(scm(d), "u", 1, "anderer")).toBeUndefined();
    expect(await fetchOwnDiff(scm({ ...d, truncated: true }), "u", 1)).toBeUndefined();
    expect((await fetchOwnDiff(scm(d), "u", 1, "h"))?.hunks).toHaveProperty("a");
  });
  it("Fehler des Plugins werfen", async () => {
    await expect(fetchOwnDiff({ getPullRequestDiff: async () => { throw new Error("kaputt"); } } as never, "u", 1)).rejects.toThrow("kaputt");
  });
});
