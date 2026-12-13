import { describe, expect, it } from "vitest";
import { effectiveWorkerCapacity, workerCapacityInfo } from "../src/settings.js";

const eff = (v: number, source = "default") => ({ "worker.concurrency": { value: v, source }, "agent.timeoutMs": { value: 1, source } }) as never;

describe("effectiveWorkerCapacity", () => {
  it("nimmt den UI-Wert vor dem Grundwert", () => {
    expect(effectiveWorkerCapacity({ concurrencyUi: 3, effective: eff(1) })).toBe(3);
    expect(workerCapacityInfo({ concurrencyUi: 3, effective: eff(1) }).source).toBe("ui");
  });
  it("nimmt ohne UI-Wert den Grundwert (auch über 8)", () => {
    expect(effectiveWorkerCapacity({ concurrencyUi: null, effective: eff(2, "env") })).toBe(2);
    expect(effectiveWorkerCapacity({ concurrencyUi: null, effective: eff(12, "env") })).toBe(12);
  });
  it("begrenzt den UI-Wert auf 8", () => {
    expect(effectiveWorkerCapacity({ concurrencyUi: 20, effective: eff(1) })).toBe(8);
  });
  it("alter Worker ohne Feld ergibt 1", () => {
    expect(effectiveWorkerCapacity({ concurrencyUi: null, effective: {} as never })).toBe(1);
  });
});
