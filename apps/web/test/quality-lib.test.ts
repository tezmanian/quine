import { describe, expect, it } from "vitest";
import { changeText, formatValue, lightOf, sortChecks, sparkPoints } from "@/lib/quality";

describe("lib/quality", () => {
  it("Ampel: grün, gelb (rot bei info/warn), rot (nur block), grau (übersprungen)", () => {
    expect(lightOf({ status: "green", level: "block" })).toBe("green");
    expect(lightOf({ status: "red", level: "warn" })).toBe("yellow");
    expect(lightOf({ status: "red", level: "info" })).toBe("yellow");
    expect(lightOf({ status: "red", level: "block" })).toBe("red");
    expect(lightOf({ status: "skipped", level: "block" })).toBe("grey");
  });

  it("Werte: Prozent, Größen, Zahlen", () => {
    expect(formatValue("coverage", 83.456, "de")).toBe("83,46 %");
    expect(formatValue("bundle", 2048, "en")).toBe("2 KB");
    expect(formatValue("bundle", 3 * 1024 * 1024, "en")).toBe("3 MB");
    expect(formatValue("lint", 7, "de")).toBe("7");
    expect(formatValue("lint", undefined, "de")).toBeUndefined();
  });

  it("alt → neu", () => {
    expect(changeText({ id: "lint", level: "warn", status: "red", value: 9, previous: 5 }, "de")).toBe("5 → 9");
    expect(changeText({ id: "lint", level: "warn", status: "skipped", value: 9 }, "de")).toBe("9");
    expect(changeText({ id: "lint", level: "warn", status: "skipped" }, "de")).toBeUndefined();
  });

  it("feste Reihenfolge, Unbekanntes zuletzt", () => {
    expect(sortChecks([{ id: "neu" }, { id: "docs" }, { id: "coverage" }]).map((c) => c.id)).toEqual(["coverage", "docs", "neu"]);
  });

  it("Verlaufslinie: 30 Tage, 100 % oben", () => {
    const now = new Date("2026-12-30T12:00:00Z");
    expect(sparkPoints([{ date: "2026-12-01", health: 0 }, { date: "2026-12-30", health: 100 }], 290, 100, now)).toBe("0,100 290,0");
    expect(sparkPoints([], 10, 10, now)).toBe("");
  });
});
