import { describe, expect, it } from "vitest";
import { MAX_HISTORY_VALUE, clipHistoryValue, historyEntrySchema } from "../src/settings-history.js";

const base = { action: "set", by: "Ada", byId: "u1", at: "2026-12-11T10:00:00.000Z" } as const;

describe("settings-history Schema", () => {
  it("alte Einträge (nur Länge) und neue (Feld, alt, neu) sind gültig", () => {
    expect(historyEntrySchema.safeParse({ ...base, key: "prompts.implementer", length: 5 }).success).toBe(true);
    expect(historyEntrySchema.safeParse({ ...base, key: "agents:x", field: "prompt", old: "", new: "neu", length: 3 }).success).toBe(true);
    expect(historyEntrySchema.safeParse({ ...base, key: "agents:x", field: "prompt", new: "x".repeat(MAX_HISTORY_VALUE + 2) }).success).toBe(false);
  });
  it("Kürzung auf die Höchstlänge mit Auslassung", () => {
    expect(clipHistoryValue("kurz")).toBe("kurz");
    expect(clipHistoryValue("a".repeat(MAX_HISTORY_VALUE))).toHaveLength(MAX_HISTORY_VALUE);
    const clipped = clipHistoryValue("a".repeat(MAX_HISTORY_VALUE + 50));
    expect(clipped).toHaveLength(MAX_HISTORY_VALUE + 1);
    expect(clipped.endsWith("…")).toBe(true);
    expect(historyEntrySchema.safeParse({ ...base, key: "agents:x", field: "prompt", new: clipped }).success).toBe(true);
  });
});
