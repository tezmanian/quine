import { describe, expect, it } from "vitest";

describe("Testlauf-Zeitzone", () => {
  it("ist UTC, auch wenn TZ von außen anders gesetzt ist", () => {
    expect(process.env.TZ).toBe("UTC");
    expect(new Date(0).getHours()).toBe(0);
    expect(new Date(Date.UTC(2026, 0, 1, 12)).getTimezoneOffset()).toBe(0);
  });
});
