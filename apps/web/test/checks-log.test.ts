import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { parseChecksLine, summarizeChecks } from "@/lib/checks-log";

const msg = (text: string): AgentEvent => ({ type: "message", text });
const entries = (events: AgentEvent[]) => events.map((event, i) => ({ at: `2026-12-08T10:00:0${i}.000Z`, seq: i + 1, event }));

describe("parseChecksLine", () => {
  it("erkennt grün, rot und Hinweise am Präfix", () => {
    expect(parseChecksLine(msg("Prüfung vor dem Push: grün (Runde 1 von 1, 12 s)"))).toEqual({ state: "green", text: "grün (Runde 1 von 1, 12 s)" });
    expect(parseChecksLine(msg("Prüfung vor dem Push: rot: Code 1 (Runde 0 von 1, 3 s)"))?.state).toBe("red");
    expect(parseChecksLine(msg("Prüfung vor dem Push: läuft (Runde 0 von 1)"))?.state).toBe("info");
  });

  it("andere Ereignisse und Texte ohne Präfix sind keine Prüfzeile", () => {
    expect(parseChecksLine(msg("grün"))).toBeUndefined();
    expect(parseChecksLine({ type: "file_change", path: "a.ts" })).toBeUndefined();
  });
});

describe("summarizeChecks", () => {
  it("liefert nur die Ergebnisse (grün/rot) in der Reihenfolge des Verlaufs", () => {
    const result = summarizeChecks(entries([msg("x"), msg("Prüfung vor dem Push: läuft (Runde 0 von 1)"), msg("Prüfung vor dem Push: rot: Code 1 (Runde 0 von 1, 3 s)"), msg("Prüfung vor dem Push: grün (Runde 1 von 1, 4 s)")]));
    expect(result.map((r) => r.state)).toEqual(["red", "green"]);
  });
});
