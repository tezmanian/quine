import { describe, expect, it } from "vitest";
import { MAX_SNIPPET_LINES, MAX_SOURCE_CHARS, clipLines, decodeSource, encodePayload, livePayloadSchema, type EvidencePayload } from "../src/evidence-payload.js";

const SHA = "a".repeat(64);
const VALID: Record<string, EvidencePayload> = {
  snippet: { version: 1, kind: "snippet", ref: { file: "src/a.ts", from: 3, to: 5, commit: "abc1234", code: "x\ny", origin: "https://example.test/repo", license: "MIT" } },
  run: { version: 1, kind: "run", ref: { runId: "r1", phase: "build", excerpt: "ok" } },
  test: { version: 1, kind: "test", ref: { command: "pnpm test", result: "red", summary: "1 failed" } },
  screenshot: { version: 1, kind: "screenshot", ref: { name: "a.png", sha256: SHA, bytes: 10, page: "/board" } },
  note: { version: 1, kind: "note", ref: { text: "Beobachtung" } },
};

describe("Nachweis-Nutzlast", () => {
  it.each(Object.keys(VALID))("%s: gültig, rund um source", (kind) => {
    const payload = VALID[kind] as EvidencePayload;
    expect(decodeSource(encodePayload(payload))).toEqual({ state: "payload", payload });
  });

  it("lehnt falsche Version, unbekannte Art, fremde Felder und falsche Verweise ab", () => {
    expect(livePayloadSchema.safeParse({ ...VALID["note"], version: 2 }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "video", ref: {} }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "note", ref: { text: "x", extra: 1 } }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "note", ref: VALID["run"] && { runId: "r" } }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "test", ref: { command: "x", result: "grey", summary: "" } }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "screenshot", ref: { name: "a.png", sha256: "../../etc", bytes: 1, page: "/" } }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "snippet", ref: { file: "a", from: 5, to: 2, code: "x", origin: "o" } }).success).toBe(false);
  });

  it("Längengrenzen: Ausschnitt höchstens 40 Zeilen, Notiz und Verweise begrenzt", () => {
    const code = (n: number): string => Array.from({ length: n }, (_, i) => `l${i}`).join("\n");
    const snippet = (n: number) => ({ version: 1, kind: "snippet", ref: { file: "a", from: 1, to: n, code: code(n), origin: "o" } });
    expect(livePayloadSchema.safeParse(snippet(MAX_SNIPPET_LINES)).success).toBe(true);
    expect(livePayloadSchema.safeParse(snippet(MAX_SNIPPET_LINES + 1)).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "note", ref: { text: "x".repeat(4001) } }).success).toBe(false);
    expect(livePayloadSchema.safeParse({ version: 1, kind: "run", ref: { runId: "r", phase: "b", excerpt: "x".repeat(6001) } }).success).toBe(false);
  });

  it("encodePayload wirft über der Gesamtgrenze von source", () => {
    const big: EvidencePayload = { version: 1, kind: "test", ref: { command: "c".repeat(500), result: "green", summary: "s".repeat(6000), file: { name: "n".repeat(200), sha256: SHA, bytes: 1 } } };
    expect(encodePayload(big).length).toBeLessThanOrEqual(MAX_SOURCE_CHARS);
    expect(() => encodePayload({ ...big, ref: { ...big.ref, summary: "s".repeat(7000) } })).toThrow();
  });

  it("Löschmarker gehört zum Schema; Fremdformat wird als legacy gelesen statt zu scheitern", () => {
    expect(decodeSource(encodePayload({ version: 1, kind: "run", deleted: true }))).toEqual({ state: "deleted", kind: "run" });
    expect(decodeSource("https://example.test/tool")).toEqual({ state: "legacy", text: "https://example.test/tool" });
    expect(decodeSource('{"foo":1}')).toEqual({ state: "legacy", text: '{"foo":1}' });
    expect(decodeSource('{"version":1,"kind":"note","ref":{"text":""}}').state).toBe("legacy");
    expect(decodeSource("").state).toBe("legacy");
  });

  it("clipLines kürzt auf 40 Zeilen und vereinheitlicht Zeilenenden", () => {
    const text = Array.from({ length: 60 }, (_, i) => `z${i}`).join("\r\n");
    const clipped = clipLines(text);
    expect(clipped.split("\n")).toHaveLength(40);
    expect(clipped).not.toContain("\r");
    expect(clipLines("a\nb\nc", 2)).toBe("a\nb");
  });
});
