import { describe, expect, it } from "vitest";
import { checkCitations, citedBefore, extractMarkers, shortIdOf } from "../src/evidence-citations.js";

const P1 = "00000000-0000-7000-8000-0000000000a1";
const P2 = "00000000-0000-7000-8000-0000000000a2";
const A = "aaaaaaaa-0000-7000-8000-000000000001";
const A2 = "aaaaaaaa-0000-7000-8000-000000000002"; // gleiche Kurz-ID wie A
const B = "bbbbbbbb-0000-7000-8000-000000000001";
const OTHER = "cccccccc-0000-7000-8000-000000000001";
const known = [
  { id: A, projectId: P1, deleted: false },
  { id: A2, projectId: P1, deleted: false },
  { id: B, projectId: P1, deleted: false },
  { id: OTHER, projectId: P2, deleted: false },
  { id: "dddddddd-0000-7000-8000-000000000001", projectId: P1, deleted: true },
];
const plan = (o: Partial<{ steps: string[]; risks: string[]; evidenceIds: string[] }> = {}) => ({ steps: [], risks: [], evidenceIds: [], ...o });

describe("extractMarkers", () => {
  it("findet Marker in Schritten und Risiken, klein geschrieben, ohne Doppelte; ignoriert Fremdes", () => {
    expect(extractMarkers(["Tun [E:BBBBBBBB] und [E:bbbbbbbb]", "[E:123] [E:zzzzzzzz] [e:12345678] E:12345678"])).toEqual(["bbbbbbbb", "12345678"]);
  });
  it("shortIdOf: erste 8 Zeichen", () => expect(shortIdOf(B)).toBe("bbbbbbbb"));
});

describe("checkCitations", () => {
  it("ein Plan ohne Zitate bleibt gültig und unverändert", () => {
    expect(checkCitations(plan({ steps: ["a"] }), P1, known)).toEqual({ ok: true, evidenceIds: [] });
  });
  it("löst Marker und Kurz-IDs zu vollen IDs auf, ohne Doppelte", () => {
    expect(checkCitations(plan({ steps: ["x [E:bbbbbbbb]"], risks: ["y [E:BBBBBBBB]"], evidenceIds: [B.toUpperCase(), "bbbbbbbb"] }), P1, known)).toEqual({ ok: true, evidenceIds: [B] });
  });
  it("unbekannte ID und Marker werden einzeln gemeldet", () => {
    const r = checkCitations(plan({ steps: ["[E:99999999]"], evidenceIds: ["00000000-0000-7000-8000-0000000000ff", "kaputt"] }), P1, known);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.issues).toHaveLength(3);
  });
  it("Nachweis eines anderen Projekts zählt als unbekannt (ID und Marker)", () => {
    expect(checkCitations(plan({ evidenceIds: [OTHER] }), P1, known).ok).toBe(false);
    expect(checkCitations(plan({ steps: ["[E:cccccccc]"] }), P1, known).ok).toBe(false);
    expect(checkCitations(plan({ evidenceIds: [OTHER] }), P2, known)).toEqual({ ok: true, evidenceIds: [OTHER] });
  });
  it("mehrdeutige Kurz-ID wird abgelehnt, die volle ID geht", () => {
    const r = checkCitations(plan({ steps: ["[E:aaaaaaaa]"] }), P1, known);
    expect(r).toMatchObject({ ok: false });
    if (!r.ok) expect(r.issues[0]).toContain("mehrdeutig");
    expect(checkCitations(plan({ evidenceIds: [A] }), P1, known)).toEqual({ ok: true, evidenceIds: [A] });
  });
  it("gelöschter Nachweis: neu zitieren abgelehnt, schon zitierter bleibt erlaubt", () => {
    const gone = "dddddddd-0000-7000-8000-000000000001";
    expect(checkCitations(plan({ steps: ["[E:dddddddd]"] }), P1, known).ok).toBe(false);
    expect(checkCitations(plan({ steps: ["[E:dddddddd]"] }), P1, known, new Set([gone]))).toEqual({ ok: true, evidenceIds: [gone] });
  });
});

describe("citedBefore", () => {
  it("sammelt IDs und Marker früherer Pläne", () => {
    const set = citedBefore([plan({ evidenceIds: [A] }), plan({ steps: ["[E:bbbbbbbb]"] }), plan({ evidenceIds: ["bbbbbbbb"] })], known);
    expect([...set].sort()).toEqual([A, B].sort());
  });
});
