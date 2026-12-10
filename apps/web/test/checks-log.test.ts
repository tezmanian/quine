import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { groupChecksByAttempt, parseChecksLine, summarizeChecks } from "@/lib/checks-log";
import { createFormat } from "@/i18n/format";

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

describe("Uhrzeit und Versuche", () => {
  const at = (s: string) => `2026-12-09T${s}.000Z`;
  const e = (text: string, time: string, seq: number) => ({ at: at(time), seq, event: msg(text) });
  const red = (r: number, time: string, seq: number) => e(`Prüfung vor dem Push: rot: Code 1 (Runde ${r} von 3, 3 s)`, time, seq);

  it("jede Zeile trägt die Zeit des Ereignisses", () => {
    expect(summarizeChecks([red(0, "19:27:05", 1)])[0]?.at).toBe(at("19:27:05"));
  });

  it("ein Versuch: eine Gruppe", () => {
    const g = groupChecksByAttempt([red(0, "19:00:00", 1), red(1, "19:01:00", 2), e("Prüfung vor dem Push: grün (Runde 2 von 3, 4 s)", "19:02:00", 3)]);
    expect(g).toHaveLength(1);
    expect(g[0]).toMatchObject({ attempt: 1, startedAt: at("19:00:00") });
    expect(g[0]?.lines).toHaveLength(3);
  });

  it("zwei Versuche: nach grün oder letzter Runde, und wenn die Zählung wieder bei Runde 0 beginnt", () => {
    const g = groupChecksByAttempt([red(0, "19:00:00", 1), red(3, "19:01:00", 2), red(0, "19:27:00", 3), e("Prüfung vor dem Push: grün (Runde 1 von 3, 4 s)", "19:28:00", 4)]);
    expect(g.map((x) => [x.attempt, x.lines.length, x.startedAt])).toEqual([[1, 2, at("19:00:00")], [2, 2, at("19:27:00")]]);
    const g2 = groupChecksByAttempt([red(0, "19:00:00", 1), red(0, "19:05:00", 2)]);
    expect(g2).toHaveLength(2);
    expect(groupChecksByAttempt([])).toEqual([]);
  });

  it("Uhrzeit mit createFormat in UTC", () => {
    const f = createFormat("de", "UTC");
    expect(f.time(at("19:27:05"))).toBe("19:27:05");
    expect(f.time(at("19:27:05"), false)).toBe("19:27");
  });
});
