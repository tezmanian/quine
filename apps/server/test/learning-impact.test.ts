import { describe, expect, it } from "vitest";
import { MAX_COUNTED, REMOVE_AFTER_DAYS, measureImpact, removalCandidates, ruleAgeDays, syncRules, type RuleState } from "../src/learning-impact.js";

const NOW = new Date("2026-12-10T12:00:00Z");
const day = (n: number): Date => new Date(Date.parse("2026-12-10T00:00:00Z") + n * 86_400_000);

const active = (id: string, since: string, evidence: string[] = ["E1", "E2"]) => ({ id, since, evidence, roles: ["implementer"] });
const state = (id = "r", since = "2026-12-10", evidence: string[] = ["E1", "E2"]): RuleState => syncRules([], [active(id, since, evidence)], NOW).rules[0] as RuleState;

describe("Regeln übernehmen (syncRules)", () => {
  it("neue Regel: Belege zählen als davor, keine Treffer danach", () => {
    const r = state();
    expect(r.hits).toEqual({ before: 2, after: 0 });
    expect(r.firstSeenAt).toBe(NOW.toISOString());
  });

  it("bekannte Regel behält die Zähler; geändertes „seit“ beginnt neu; nicht mehr gemeldete entfallen", () => {
    const measured = measureImpact({ rules: [state()], events: [{ id: "E5", at: "2026-12-11T00:00:00Z" }], matches: [{ event: "E5", rule: "r" }], now: NOW }).rules;
    const again = syncRules(measured, [active("r", "2026-12-10")], day(5)).rules;
    expect(again[0]?.hits).toEqual({ before: 2, after: 1, lastAt: "2026-12-11T00:00:00.000Z" });
    expect(syncRules(measured, [active("r", "2026-12-20")], day(5)).rules[0]?.hits).toEqual({ before: 2, after: 0 });
    expect(syncRules(measured, [], day(5)).rules).toEqual([]);
  });

  it("ungültiges Datum und doppelte Kennungen werden übergangen", () => {
    const out = syncRules([], [active("a", "gestern"), active("b", "2026-12-10"), active("b", "2026-12-11")], NOW);
    expect(out.rules.map((r) => r.id)).toEqual(["b"]);
    expect(out.skipped).toEqual(["a"]);
  });
});

describe("Wirkung messen (measureImpact)", () => {
  it("zählt an der Grenze „seit“: davor < seit ≤ danach", () => {
    const events = [
      { id: "E3", at: "2026-12-09T23:59:59.999Z" },
      { id: "E4", at: "2026-12-10T00:00:00.000Z" },
      { id: "E5", at: "2026-12-12T08:00:00.000Z" },
    ];
    const out = measureImpact({ rules: [state()], events, matches: events.map((e) => ({ event: e.id, rule: "r" })), now: NOW });
    expect(out.dropped).toEqual([]);
    expect(out.rules[0]?.hits).toEqual({ before: 3, after: 2, lastAt: "2026-12-12T08:00:00.000Z" });
    expect(out.rules[0]?.lastCheckedAt).toBe(NOW.toISOString());
  });

  it("zählt kein Ereignis doppelt (auch nicht Belege, wiederholte Zuordnung, späterer Lauf)", () => {
    const events = [{ id: "E1", at: "2026-12-01T00:00:00Z" }, { id: "E6", at: "2026-12-11T00:00:00Z" }];
    const matches = [{ event: "E1", rule: "r" }, { event: "E6", rule: "r" }, { event: "E6", rule: "r" }];
    const first = measureImpact({ rules: [state()], events, matches, now: NOW });
    expect(first.rules[0]?.hits).toEqual({ before: 2, after: 1, lastAt: "2026-12-11T00:00:00.000Z" });
    const second = measureImpact({ rules: first.rules, events, matches, now: NOW });
    expect(second.rules[0]?.hits).toEqual(first.rules[0]?.hits);
  });

  it("verwirft unbekannte Ereignisse und Regeln und nennt sie", () => {
    const out = measureImpact({ rules: [state()], events: [{ id: "E7", at: "2026-12-11T00:00:00Z" }], matches: [{ event: "E99", rule: "r" }, { event: "E7", rule: "gibt-es-nicht" }, { event: "E7", rule: "r" }], now: NOW });
    expect(out.dropped.map((d) => [d.event, d.rule])).toEqual([["E99", "r"], ["E7", "gibt-es-nicht"]]);
    expect(out.rules[0]?.hits.after).toBe(1);
  });

  it("der gespeicherte Zähler bleibt, wenn die Ereignisliste gekürzt ist (leere Liste)", () => {
    const first = measureImpact({ rules: [state()], events: [{ id: "E8", at: "2026-12-11T00:00:00Z" }], matches: [{ event: "E8", rule: "r" }], now: NOW });
    const later = measureImpact({ rules: first.rules, events: [], matches: [], now: day(30) });
    expect(later.rules[0]?.hits).toEqual(first.rules[0]?.hits);
  });

  it("begrenzt die Liste der gezählten Kennungen", () => {
    const events = Array.from({ length: MAX_COUNTED + 50 }, (_, i) => ({ id: `E${i + 10}`, at: "2026-12-11T00:00:00Z" }));
    const out = measureImpact({ rules: [state()], events, matches: events.map((e) => ({ event: e.id, rule: "r" })), now: NOW });
    expect(out.rules[0]?.counted).toHaveLength(MAX_COUNTED);
    expect(out.rules[0]?.hits.after).toBe(MAX_COUNTED + 50);
  });
});

describe("Kandidaten zum Entfernen", () => {
  const measured = (): RuleState[] => measureImpact({ rules: [state()], events: [], matches: [], now: NOW }).rules;

  it("nach 89 Tagen ohne Treffer kein Kandidat, nach 90 Tagen schon", () => {
    expect(REMOVE_AFTER_DAYS).toBe(90);
    expect(ruleAgeDays("2026-12-10", day(89))).toBe(89);
    expect(removalCandidates(measured(), day(89))).toEqual([]);
    expect(removalCandidates(measured(), day(90)).map((r) => r.id)).toEqual(["r"]);
  });

  it("mit Treffer danach kein Kandidat", () => {
    const rules = measureImpact({ rules: [state()], events: [{ id: "E9", at: "2026-12-20T00:00:00Z" }], matches: [{ event: "E9", rule: "r" }], now: NOW }).rules;
    expect(removalCandidates(rules, day(200))).toEqual([]);
  });

  it("ohne Messung (nie als aktiv gemeldet und geprüft) kein Kandidat", () => {
    expect(removalCandidates([state()], day(200))).toEqual([]);
  });

  it("eine schon vorgeschlagene Regel wird innerhalb der Frist nicht erneut vorgeschlagen", () => {
    const rules = measured().map((r) => ({ ...r, removeProposedAt: day(90).toISOString() }));
    expect(removalCandidates(rules, day(100))).toEqual([]);
    expect(removalCandidates(rules, day(181)).map((r) => r.id)).toEqual(["r"]);
  });
});
