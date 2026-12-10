import { describe, expect, it } from "vitest";
import { settingsVersion } from "@/lib/settings-form";

const rows = (value: string, isSet: boolean) => [{ id: "a", rows: [{ key: "k", value, isSet }] }];

describe("settingsVersion", () => {
  it("bleibt bei gleichen Werten gleich", () => {
    expect(settingsVersion(rows("1", true))).toBe(settingsVersion(rows("1", true)));
  });
  it("ändert sich nach Speichern (anderer Wert) und Zurücksetzen (nicht mehr gesetzt)", () => {
    const v1 = settingsVersion(rows("1", true));
    expect(settingsVersion(rows("2", true))).not.toBe(v1);
    expect(settingsVersion(rows("", false))).not.toBe(v1);
  });
  it("berücksichtigt die Projektfelder", () => {
    expect(settingsVersion(rows("1", true), { name: "A" })).not.toBe(settingsVersion(rows("1", true), { name: "B" }));
  });
});

import { appliedFormVersion } from "@/lib/settings-form";

describe("appliedFormVersion", () => {
  it("baut neu auf, wenn sich die Version ändert und nichts eingegeben wurde", () => {
    expect(appliedFormVersion("a", "b", false)).toBe("b");
  });
  it("behält die Version bei Eingabe seit dem Absenden (auch bei geänderten Server-Werten per Live-Refresh)", () => {
    expect(appliedFormVersion("a", "b", true)).toBe("a");
  });
  it("bleibt bei gleicher Version", () => {
    expect(appliedFormVersion("a", "a", true)).toBe("a");
    expect(appliedFormVersion("a", "a", false)).toBe("a");
  });
});
