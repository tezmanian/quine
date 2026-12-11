import { createFormat } from "@/i18n/format";
import { isValidTimeZone, resolveTimeZone } from "@/i18n/timezone";
import { dateTimeText } from "@/lib/archive";
import { formatTime } from "@/lib/merge-history";
import { describe, expect, it } from "vitest";

describe("Testlauf-Zeitzone", () => {
  it("ist UTC, auch wenn TZ von außen anders gesetzt ist", () => {
    expect(process.env.TZ).toBe("UTC");
    expect(new Date(0).getHours()).toBe(0);
    expect(new Date(Date.UTC(2026, 0, 1, 12)).getTimezoneOffset()).toBe(0);
  });
});

describe("resolveTimeZone", () => {
  it("Rangfolge Cookie > QUINE_TIMEZONE > UTC", () => {
    expect(resolveTimeZone({ cookie: "Asia/Tokyo", env: "Europe/Berlin" })).toEqual({ timeZone: "Asia/Tokyo", isFallbackUtc: false });
    expect(resolveTimeZone({ env: "Europe/Berlin" })).toEqual({ timeZone: "Europe/Berlin", isFallbackUtc: false });
    expect(resolveTimeZone({})).toEqual({ timeZone: "UTC", isFallbackUtc: true });
  });
  it("ungültige Namen werden verworfen", () => {
    expect(resolveTimeZone({ cookie: "Mars/Olympus", env: "Europe/Berlin" }).timeZone).toBe("Europe/Berlin");
    expect(resolveTimeZone({ cookie: "<x>", env: "" })).toEqual({ timeZone: "UTC", isFallbackUtc: true });
    expect(isValidTimeZone("")).toBe(false);
    expect(isValidTimeZone("Europe/Berlin")).toBe(true);
  });
});

describe("Anzeige in der Nutzer-Zeitzone (Prozess-TZ UTC)", () => {
  const at = "2026-12-10T14:04:30Z";
  it("Europe/Berlin => 15:04:30, Sommerzeit +2", () => {
    expect(createFormat("de", "Europe/Berlin").time(at)).toBe("15:04:30");
    expect(formatTime(at, "Europe/Berlin")).toBe("15:04:30");
    expect(formatTime("2026-07-10T14:04:30Z", "Europe/Berlin")).toBe("16:04:30");
  });
  it("UTC-Rückfall wird gekennzeichnet", () => {
    expect(createFormat("de", "UTC", true).time(at)).toMatch(/^14:04:30\s?UTC$/);
    expect(createFormat("de", "UTC").time(at)).toBe("14:04:30");
    expect(createFormat("de", "UTC", true).dateTime(at)).toMatch(/^10\.12\.26, 14:04\s?UTC$/);
    expect(createFormat("de", "Europe/Berlin").dateTime(at)).toBe("10.12.26, 15:04");
  });
  it("Tabellen: Datum und Uhrzeit in der Nutzer-Zone", () => {
    expect(dateTimeText(at, "Europe/Berlin")).toBe("10.12.2026, 15:04");
    expect(dateTimeText("2026-12-10T23:30:00Z", "Europe/Berlin")).toBe("11.12.2026, 00:30");
  });
});

describe("Kennzeichnung des UTC-Rückfalls", () => {
  const at = "2026-12-10T14:04:30Z";
  for (const locale of ["de", "en"] as const) {
    it(`formatTime/dateTimeText (${locale})`, () => {
      expect(formatTime(at, "Europe/Berlin", locale, false)).not.toMatch(/UTC/);
      expect(formatTime(at, "UTC", locale, true)).toMatch(/UTC$/);
      expect(dateTimeText(at, "Europe/Berlin", locale, false)).not.toMatch(/UTC/);
      expect(dateTimeText(at, "UTC", locale, true)).toMatch(/UTC$/);
    });
  }
  it("de: genaue Form", () => {
    expect(formatTime(at, "UTC", "de", true)).toMatch(/^14:04:30\s?UTC$/);
    expect(dateTimeText(at, "UTC", "de", true)).toMatch(/^10\.12\.2026, 14:04\s?UTC$/);
  });
});
