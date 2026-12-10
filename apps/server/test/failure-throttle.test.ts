import { describe, expect, it } from "vitest";
import { FailureThrottle, REPEAT_AFTER_MS } from "../src/failure-throttle.js";

const make = () => {
  let t = Date.parse("2026-12-09T10:00:00Z");
  const throttle = new FailureThrottle(() => new Date(t));
  return { throttle, advance: (ms: number) => (t += ms) };
};

describe("FailureThrottle", () => {
  it("meldet neu, schweigt bei gleichem Text, meldet bei geändertem Text", () => {
    const { throttle } = make();
    expect(throttle.shouldReport("a", "HTTP 403")).toBe(true);
    expect(throttle.shouldReport("a", "HTTP 403")).toBe(false);
    expect(throttle.shouldReport("a", "HTTP 500")).toBe(true);
    expect(throttle.shouldReport("a", "HTTP 500")).toBe(false);
  });

  it("meldet nach einer Stunde erneut", () => {
    const { throttle, advance } = make();
    expect(throttle.shouldReport("a", "x")).toBe(true);
    advance(REPEAT_AFTER_MS - 1);
    expect(throttle.shouldReport("a", "x")).toBe(false);
    advance(1);
    expect(throttle.shouldReport("a", "x")).toBe(true);
    expect(throttle.shouldReport("a", "x")).toBe(false);
  });

  it("recovered meldet einen bekannten Schlüssel genau einmal; danach wird neu gemeldet", () => {
    const { throttle } = make();
    expect(throttle.recovered("a")).toBe(false);
    throttle.shouldReport("a", "x");
    expect(throttle.recovered("a")).toBe(true);
    expect(throttle.recovered("a")).toBe(false);
    expect(throttle.shouldReport("a", "x")).toBe(true);
  });

  it("Schlüssel sind unabhängig; recoveredPrefix räumt alle mit dem Anfang ab", () => {
    const { throttle } = make();
    expect(throttle.shouldReport("p:1:a", "x")).toBe(true);
    expect(throttle.shouldReport("p:1:b", "x")).toBe(true);
    expect(throttle.shouldReport("p:2", "x")).toBe(true);
    expect(throttle.shouldReport("p:2", "x")).toBe(false);
    expect(throttle.recoveredPrefix("p:1")).toBe(true);
    expect(throttle.recoveredPrefix("p:1")).toBe(false);
    expect(throttle.shouldReport("p:2", "x")).toBe(false);
  });
});
