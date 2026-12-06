import { describe, expect, it } from "vitest";
import { describeEvent, mergeHistory, type LogLine } from "@/lib/merge-history";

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
    expect(describeEvent({ type: "message", text: "Hallo" })).toEqual({ kind: "Agent", text: "Hallo" });
    expect(describeEvent({ type: "tool_call", name: "Read", input: { file_path: "/workspace/a.ts" } })).toEqual({ kind: "Werkzeug", text: "Read /workspace/a.ts" });
    expect(describeEvent({ type: "tool_call", name: "Bash", input: { command: "npm test" } }).text).toBe("Bash npm test");
    expect(describeEvent({ type: "tool_call", name: "X", input: undefined }).text).toBe("X");
    expect(describeEvent({ type: "approval_request", action: "git push", risk: "high" }).kind).toContain("hohes Risiko");
    expect(describeEvent({ type: "file_change", path: "a.ts" })).toEqual({ kind: "Datei", text: "a.ts" });
    expect(describeEvent({ type: "usage", tokens: 12 })).toEqual({ kind: "Verbrauch", text: "12 Token" });
    expect(describeEvent({ type: "usage", limitHit: true, resetsAt: "2026-12-07T00:00:00Z" })).toEqual({ kind: "Abo-Limit", text: "erreicht, weiter ab 2026-12-07T00:00:00Z" });
    expect(describeEvent({ type: "done", ok: true, summary: "fertig" })).toEqual({ kind: "Fertig", text: "fertig" });
    expect(describeEvent({ type: "done", ok: false, summary: "kaputt" }).kind).toBe("Fehlgeschlagen");
  });
});
