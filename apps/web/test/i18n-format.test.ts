import { describe, expect, it } from "vitest";
import { createFormat } from "@/i18n/format";

const at = "2026-12-09T14:05:09Z";
const de = createFormat("de", "UTC");
const en = createFormat("en", "UTC");

describe("Format", () => {
  it("Datum und Uhrzeit", () => {
    expect(de.dateTime(at)).toBe("09.12.26, 14:05");
    expect(en.dateTime(at)).toMatch(/^12\/9\/26, 2:05\s?PM$/);
    expect(de.date(at)).toBe("09.12.26");
    expect(de.time(at)).toBe("14:05:09");
    expect(de.time(at, false)).toBe("14:05");
    expect(en.time(at, false)).toMatch(/^02:05\s?PM$/);
  });

  it("Zahlen", () => {
    expect(de.number(1234.56)).toBe("1.234,6");
    expect(en.number(1234.56)).toBe("1,234.6");
    expect(de.number(3, 0)).toBe("3");
  });

  it("Dauer", () => {
    expect(de.duration(125_000)).toBe("2 Min. 5 Sek.");
    expect(en.duration(125_000)).toBe("2 min 5 sec");
    expect(en.duration(3_700_000)).toBe("1 hr 1 min 40 sec");
    expect(en.duration(0)).toBe("0 sec");
  });

  it("relative Zeit", () => {
    const now = new Date("2026-12-09T14:05:09Z");
    expect(en.relative("2026-12-09T14:00:09Z", now)).toBe("5 minutes ago");
    expect(de.relative("2026-12-09T14:00:09Z", now)).toBe("vor 5 Minuten");
    expect(en.relative("2026-12-11T14:05:09Z", now)).toBe("in 2 days");
  });
});
