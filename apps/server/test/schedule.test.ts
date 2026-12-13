import { describe, expect, it } from "vitest";
import { isOpen, isOutsideHours, nextOpen, parseWindows, phaseOfKind, resolveTimeZone, serverTimeZone, validateWindows } from "../src/schedule.js";

const d = (iso: string): Date => new Date(iso);
const BERLIN = "Europe/Berlin";
const next = (text: string, tz: string, now: string): string | undefined => nextOpen(parseWindows(text), tz, d(now))?.toISOString();
const open = (text: string, tz: string, now: string): boolean => isOpen(parseWindows(text), tz, d(now));

describe("parseWindows / validateWindows", () => {
  it("Tage, Bereiche, Listen, täglich, englisch und Kommentare", () => {
    expect(parseWindows("Mo-Fr 08:00-18:00")).toEqual([{ days: [0, 1, 2, 3, 4], startMin: 480, endMin: 1080 }]);
    expect(parseWindows("Sa,So 00:00-24:00")).toEqual([{ days: [5, 6], startMin: 0, endMin: 1440 }]);
    expect(parseWindows("# nachts\n\n22:00-06:00  # täglich")).toEqual([{ days: [0, 1, 2, 3, 4, 5, 6], startMin: 1320, endMin: 360 }]);
    expect(parseWindows("mon-wed, Fri 9:00 - 10:30")[0]).toEqual({ days: [0, 1, 2, 4], startMin: 540, endMin: 630 });
    expect(parseWindows("Fr-Mo 00:00-24:00")[0]?.days).toEqual([0, 4, 5, 6]);
    expect(parseWindows("")).toEqual([]);
  });

  it("Fehlermeldungen nennen die Zeilennummer", () => {
    expect(validateWindows("Mo-Fr 08:00-18:00\nSa,So 00:00-24:00")).toBeNull();
    expect(validateWindows("")).toBeNull();
    expect(validateWindows("Mo-Fr 08:00-18:00\nquatsch")).toMatch(/^Zeile 2: /);
    expect(validateWindows("Xx 08:00-18:00")).toMatch(/^Zeile 1: Ungültiger Tag/);
    expect(validateWindows("\n\n08:00-25:00")).toMatch(/^Zeile 3: Ungültige Uhrzeit/);
    expect(validateWindows("24:00-02:00")).toMatch(/^Zeile 1: Ungültige Uhrzeit/);
    expect(validateWindows("08:60-09:00")).toMatch(/Ungültige Uhrzeit/);
    expect(validateWindows("08:00-08:00")).toMatch(/nicht gleich/);
    expect(validateWindows("Mo,,Di 08:00-09:00")).toMatch(/^Zeile 1: /);
    expect(validateWindows(Array.from({ length: 51 }, () => "08:00-09:00").join("\n"))).toMatch(/Höchstens 50/);
  });
});

describe("isOpen", () => {
  it("leere Liste: immer offen", () => {
    expect(isOpen([], BERLIN, d("2026-12-12T03:00:00Z"))).toBe(true);
  });

  it("Europe/Berlin im Winter (UTC+1)", () => {
    const w = "Mo-Fr 08:00-18:00";
    expect(open(w, BERLIN, "2026-12-14T06:59:00Z")).toBe(false); // Mo 07:59
    expect(open(w, BERLIN, "2026-12-14T07:00:00Z")).toBe(true); // Mo 08:00
    expect(open(w, BERLIN, "2026-12-14T16:59:00Z")).toBe(true);
    expect(open(w, BERLIN, "2026-12-14T17:00:00Z")).toBe(false); // 18:00
    expect(open(w, BERLIN, "2026-12-12T10:00:00Z")).toBe(false); // Sa
    expect(open(w, "UTC", "2026-12-14T08:00:00Z")).toBe(true);
    expect(open(w, "UTC", "2026-12-14T07:59:00Z")).toBe(false);
  });

  it("Fenster über Mitternacht gehört zum Starttag", () => {
    const w = "Fr 22:00-06:00";
    expect(open(w, "UTC", "2026-12-11T21:59:00Z")).toBe(false);
    expect(open(w, "UTC", "2026-12-11T23:00:00Z")).toBe(true); // Fr
    expect(open(w, "UTC", "2026-12-12T05:59:00Z")).toBe(true); // Sa früh
    expect(open(w, "UTC", "2026-12-12T06:00:00Z")).toBe(false);
    expect(open(w, "UTC", "2026-12-12T23:00:00Z")).toBe(false); // Sa Abend: nicht Freitag
    expect(open(w, "UTC", "2026-12-06T03:00:00Z")).toBe(false); // Samstagnacht gehört nicht dazu
  });

  it("Wochenwechsel: Sonntagnacht reicht in den Montag", () => {
    const w = "So 22:00-02:00";
    expect(open(w, "UTC", "2026-12-14T01:30:00Z")).toBe(true); // Mo früh
    expect(open(w, "UTC", "2026-12-14T02:00:00Z")).toBe(false);
  });

  it("Sommerzeit Frühjahr 2026-03-29: Fenster, das die Umstellung überspannt", () => {
    const w = "22:00-06:00";
    expect(open(w, BERLIN, "2026-03-28T20:59:00Z")).toBe(false); // Sa 21:59 CET
    expect(open(w, BERLIN, "2026-03-28T21:00:00Z")).toBe(true); // 22:00 CET
    expect(open(w, BERLIN, "2026-03-29T01:30:00Z")).toBe(true); // 03:30 CEST
    expect(open(w, BERLIN, "2026-03-29T03:59:00Z")).toBe(true); // 05:59 CEST
    expect(open(w, BERLIN, "2026-03-29T04:00:00Z")).toBe(false); // 06:00 CEST
  });

  it("übersprungene Stunde wandert nach vorn: Beginn 02:30 gilt ab der Umstellung", () => {
    const w = "02:30-04:00";
    expect(open(w, BERLIN, "2026-03-29T00:59:00Z")).toBe(false); // 01:59 CET
    expect(open(w, BERLIN, "2026-03-29T01:00:00Z")).toBe(true); // 03:00 CEST
    expect(open(w, BERLIN, "2026-03-29T02:00:00Z")).toBe(false); // 04:00 CEST
  });

  it("doppelte Stunde Herbst 2026-10-25: Fenster ist in beiden Durchläufen offen", () => {
    const w = "02:30-03:30";
    expect(open(w, BERLIN, "2026-10-25T00:29:00Z")).toBe(false); // 02:29 CEST
    expect(open(w, BERLIN, "2026-10-25T00:30:00Z")).toBe(true); // 02:30 CEST
    expect(open(w, BERLIN, "2026-10-25T01:30:00Z")).toBe(true); // 02:30 CET (zweites Mal)
    expect(open(w, BERLIN, "2026-10-25T02:29:00Z")).toBe(true); // 03:29 CET
    expect(open(w, BERLIN, "2026-10-25T02:30:00Z")).toBe(false);
  });
});

describe("nextOpen", () => {
  it("Wochenende → Montag früh (Winter und Sommer)", () => {
    expect(next("Mo-Fr 08:00-18:00", BERLIN, "2026-12-12T10:00:00Z")).toBe("2026-12-14T07:00:00.000Z");
    expect(next("Mo-Fr 08:00-18:00", BERLIN, "2026-07-11T10:00:00Z")).toBe("2026-07-13T06:00:00.000Z"); // CEST
    expect(next("Mo-Fr 08:00-18:00", "UTC", "2026-12-12T10:00:00Z")).toBe("2026-12-14T08:00:00.000Z");
  });

  it("heute noch, sonst nächster Tag; mehrere Fenster: das früheste", () => {
    const w = "08:00-09:00\n20:00-21:00";
    expect(next(w, "UTC", "2026-12-12T07:00:00Z")).toBe("2026-12-12T08:00:00.000Z");
    expect(next(w, "UTC", "2026-12-12T10:00:00Z")).toBe("2026-12-12T20:00:00.000Z");
    expect(next(w, "UTC", "2026-12-12T22:00:00Z")).toBe("2026-12-13T08:00:00.000Z");
  });

  it("Wochenwechsel: Sonntagsfenster von Montag aus", () => {
    expect(next("So 23:00-24:00", BERLIN, "2026-12-14T12:00:00Z")).toBe("2026-12-20T22:00:00.000Z");
  });

  it("Lokaler Tag, nicht UTC-Tag: Berlin Mitternacht", () => {
    // 2026-12-12 23:30Z = Sonntag 00:30 Berlin; Fenster So 08:00 beginnt am selben lokalen Tag
    expect(next("So 08:00-09:00", BERLIN, "2026-12-12T23:30:00Z")).toBe("2026-12-13T07:00:00.000Z");
  });

  it("Frühjahrsumstellung: Beginn in der fehlenden Stunde = Zeitpunkt der Umstellung", () => {
    expect(next("02:30-04:00", BERLIN, "2026-03-28T23:00:00Z")).toBe("2026-03-29T01:00:00.000Z");
    expect(next("02:00-04:00", BERLIN, "2026-03-28T23:00:00Z")).toBe("2026-03-29T01:00:00.000Z");
    // nach der Umstellung: Berlin ist UTC+2
    expect(next("09:00-10:00", BERLIN, "2026-03-29T01:30:00Z")).toBe("2026-03-29T07:00:00.000Z");
  });

  it("Herbstumstellung: Beginn in der doppelten Stunde = erstes Auftreten", () => {
    expect(next("02:30-03:30", BERLIN, "2026-10-24T23:00:00Z")).toBe("2026-10-25T00:30:00.000Z");
    // nach dem ersten Durchlauf zählt der Tag nicht doppelt: nächster Beginn ist der Folgetag (02:30 CET = 01:30Z)
    expect(next("02:30-03:30", BERLIN, "2026-10-25T00:31:00Z")).toBe("2026-10-26T01:30:00.000Z");
  });

  it("Fenster über die Umstellung: Beginn am Vorabend", () => {
    expect(next("22:00-06:00", BERLIN, "2026-03-28T12:00:00Z")).toBe("2026-03-28T21:00:00.000Z");
    expect(next("22:00-06:00", BERLIN, "2026-03-29T04:00:00Z")).toBe("2026-03-29T20:00:00.000Z"); // 22:00 CEST
  });

  it("kein Fenster in Reichweite → undefined", () => {
    expect(nextOpen([], "UTC", d("2026-12-12T00:00:00Z"))).toBeUndefined();
    expect(nextOpen([{ days: [], startMin: 0, endMin: 60 }], "UTC", d("2026-12-12T00:00:00Z"))).toBeUndefined();
  });
});

describe("Zeitzone und Phasen", () => {
  it("ungültige oder leere Zeitzone fällt auf die des Servers zurück", () => {
    expect(resolveTimeZone("Nirgendwo/Land")).toBe(serverTimeZone());
    expect(resolveTimeZone("")).toBe(serverTimeZone());
    expect(resolveTimeZone(BERLIN)).toBe(BERLIN);
    expect(isOpen(parseWindows("08:00-09:00"), "Nirgendwo/Land", d("2026-12-12T12:00:00Z"))).toBeTypeOf("boolean");
  });

  it("Planung und Bau", () => {
    expect(["plan", "plan-review", "answerer"].map((k) => phaseOfKind(k as never))).toEqual(["plan", "plan", "plan"]);
    expect(["build", "review", "learner"].map((k) => phaseOfKind(k as never))).toEqual(["build", "build", "build"]);
  });

  it("isOutsideHours folgt applyTo", () => {
    const windows = parseWindows("08:00-09:00");
    const at = d("2026-12-12T12:00:00Z");
    expect(isOutsideHours({ windows, timezone: "UTC", applyTo: "both" }, "plan", at)).toBe(true);
    expect(isOutsideHours({ windows, timezone: "UTC", applyTo: "both" }, "build", at)).toBe(true);
    expect(isOutsideHours({ windows, timezone: "UTC", applyTo: "plan" }, "build", at)).toBe(false);
    expect(isOutsideHours({ windows, timezone: "UTC", applyTo: "build" }, "plan", at)).toBe(false);
    expect(isOutsideHours({ windows, timezone: "UTC", applyTo: "build" }, "review", at)).toBe(true);
    expect(isOutsideHours({ windows: [], timezone: "UTC", applyTo: "both" }, "build", at)).toBe(false);
    expect(isOutsideHours({ windows, timezone: "UTC", applyTo: "both" }, "build", d("2026-12-12T08:30:00Z"))).toBe(false);
  });
});
