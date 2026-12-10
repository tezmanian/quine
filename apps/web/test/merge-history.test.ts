import { describe, expect, it } from "vitest";
import { tDe, tEn } from "./helpers/i18n";
import { describeEvent, formatTime, mergeHistory, type LogLine } from "@/lib/merge-history";

const msg = (runId: string, text: string): LogLine => ({ runId, at: "t", event: { type: "message", text } });

describe("mergeHistory", () => {
  it("hängt gepufferte Ereignisse an den Verlauf", () => {
    expect(mergeHistory([msg("r", "1"), msg("r", "2")], [msg("r", "3")]).map((l) => (l.event as { text: string }).text)).toEqual(["1", "2", "3"]);
  });

  it("Ereignisse, die schon im Verlauf stehen und noch einmal über den WebSocket kamen, erscheinen nur einmal", () => {
    const merged = mergeHistory([msg("r", "1"), msg("r", "2")], [msg("r", "2"), msg("r", "3")]);
    expect(merged.map((l) => (l.event as { text: string }).text)).toEqual(["1", "2", "3"]);
  });

  it("längste Überlappung zählt; echte Wiederholungen davor bleiben", () => {
    const merged = mergeHistory([msg("r", "a"), msg("r", "a"), msg("r", "b")], [msg("r", "a"), msg("r", "b"), msg("r", "c")]);
    expect(merged.map((l) => (l.event as { text: string }).text)).toEqual(["a", "a", "b", "c"]);
  });

  it("ein gleiches Ereignis ohne Überlappung am Ende des Verlaufs bleibt erhalten", () => {
    const merged = mergeHistory([msg("r", "x")], [msg("r", "y"), msg("r", "x")]);
    expect(merged.map((l) => (l.event as { text: string }).text)).toEqual(["x", "y", "x"]);
  });

  it("je Lauf getrennt: gleicher Text in einem anderen Lauf ist kein Duplikat", () => {
    const merged = mergeHistory([msg("a", "hallo")], [msg("b", "hallo")]);
    expect(merged.map((l) => l.runId)).toEqual(["a", "b"]);
  });

  it("leere Eingaben", () => {
    expect(mergeHistory([], [])).toEqual([]);
    expect(mergeHistory([msg("r", "1")], [])).toHaveLength(1);
    expect(mergeHistory([], [msg("r", "1")])).toHaveLength(1);
  });
});

describe("describeEvent", () => {
  it("kurze deutsche Beschriftung je Ereignisart", () => {
    expect(describeEvent({ type: "message", text: "Hallo" }, tDe)).toEqual({ kind: "Agent", text: "Hallo" });
    expect(describeEvent({ type: "tool_call", name: "Read", input: { file_path: "/workspace/a.ts" } }, tDe)).toEqual({ kind: "Werkzeug", text: "Read /workspace/a.ts" });
    expect(describeEvent({ type: "tool_call", name: "Bash", input: { command: "npm test" } }, tDe).text).toBe("Bash npm test");
    expect(describeEvent({ type: "tool_call", name: "X", input: undefined }, tDe).text).toBe("X");
    expect(describeEvent({ type: "approval_request", action: "git push", risk: "high" }, tDe).kind).toContain("hohes Risiko");
    expect(describeEvent({ type: "file_change", path: "a.ts" }, tDe)).toEqual({ kind: "Datei", text: "a.ts" });
    expect(describeEvent({ type: "usage", tokens: 12 }, tDe)).toEqual({ kind: "Verbrauch", text: "12 Token" });
    expect(describeEvent({ type: "usage", limitHit: true, resetsAt: "2026-12-07T00:00:00Z" }, tDe)).toEqual({ kind: "Abo-Limit", text: "erreicht, weiter ab 2026-12-07T00:00:00Z" });
    expect(describeEvent({ type: "done", ok: true, summary: "fertig" }, tDe)).toEqual({ kind: "Fertig", text: "fertig" });
    expect(describeEvent({ type: "done", ok: false, summary: "kaputt" }, tDe).kind).toBe("Fehlgeschlagen");
  });
});

describe("mergeHistory mit seq (Entscheidung 0014, Punkt 7)", () => {
  const line = (runId: string, seq: number, text: string, at = `2026-12-06T10:00:0${seq}.000Z`): LogLine => ({ runId, seq, at, event: { type: "message", text } });
  const texts = (lines: LogLine[]): string[] => lines.map((l) => (l.event as { text: string }).text);

  it("was im Verlauf steht, wird nicht noch einmal gezeigt, auch wenn der Text gleich ist wie bei einem späteren Ereignis", () => {
    const merged = mergeHistory([line("r", 1, "x"), line("r", 2, "x")], [line("r", 2, "x"), line("r", 3, "x")]);
    expect(merged.map((l) => l.seq)).toEqual([1, 2, 3]); // zwei gleiche Nachrichten hintereinander bleiben erhalten
  });

  it("zwei wirklich gleiche Nachrichten an der Naht gehen nicht mehr verloren (früher: Überlappung nach Inhalt)", () => {
    const merged = mergeHistory([line("r", 1, "ok")], [line("r", 2, "ok")]);
    expect(texts(merged)).toEqual(["ok", "ok"]);
  });

  it("gepufferte Ereignisse, die doppelt ankamen, erscheinen einmal; die Reihenfolge folgt seq", () => {
    const merged = mergeHistory([line("r", 1, "a")], [line("r", 3, "c"), line("r", 2, "b"), line("r", 3, "c")]);
    expect(merged.map((l) => l.seq)).toEqual([1, 2, 3]);
  });

  it("mehrere Läufe: nach Zeit, je Lauf nach seq; eigene Zählung je Lauf", () => {
    const merged = mergeHistory([line("a", 1, "a1", "2026-12-06T10:00:01.000Z"), line("b", 1, "b1", "2026-12-06T10:00:00.000Z")], [line("a", 2, "a2", "2026-12-06T10:00:02.000Z")]);
    expect(texts(merged)).toEqual(["b1", "a1", "a2"]);
  });

  it("Zeilen ohne seq (alter Server) fallen auf die Überlappung zurück", () => {
    const old = (text: string): LogLine => ({ runId: "r", at: "t", event: { type: "message", text } });
    expect(texts(mergeHistory([old("1"), old("2")], [old("2"), old("3")]))).toEqual(["1", "2", "3"]);
  });
});

describe("describeEvent englisch", () => {
  it("Beschriftungen", () => {
    expect(describeEvent({ type: "usage", tokens: 1 }, tEn)).toEqual({ kind: "Usage", text: "1 token" });
    expect(describeEvent({ type: "usage", tokens: 12 }, tEn).text).toBe("12 tokens");
    expect(describeEvent({ type: "done", ok: false, summary: "x" }, tEn).kind).toBe("Failed");
    expect(describeEvent({ type: "approval_request", action: "a", risk: "high" }, tEn).kind).toBe("Approval needed (high risk)");
  });
});

describe("formatTime", () => {
  it("HH:MM:SS in der gewünschten Zeitzone; ungültige Zeit ergibt leeren Text", () => {
    expect(formatTime("2026-12-06T10:05:09.000Z", "UTC")).toBe("10:05:09");
    expect(formatTime("2026-12-06T10:05:09.000Z", "Europe/Berlin")).toBe("11:05:09");
    expect(formatTime("kaputt", "UTC")).toBe("");
  });
});
