import { describe, expect, it } from "vitest";
import { modelLabel, runModelsLabel } from "@/lib/model-label";
import { tDe, tEn } from "./helpers/i18n";

describe("modelLabel", () => {
  it("gesetztes Modell unverändert", () => {
    expect(modelLabel({ model: "opus", lastModel: "claude-sonnet-5-5" }, tDe)).toBe("opus");
  });
  it("leer mit Läufen: Standard der CLI (zuletzt: …)", () => {
    expect(modelLabel({ model: "", lastModel: "claude-sonnet-5-5" }, tDe)).toBe("Standard der CLI (zuletzt: claude-sonnet-5-5)");
    expect(modelLabel({ lastModel: "x" }, tEn)).toBe("CLI default (last: x)");
  });
  it("leer ohne Läufe: nur Standard der CLI", () => {
    expect(modelLabel({ model: "" }, tDe)).toBe("Standard der CLI");
  });
});

describe("runModelsLabel", () => {
  it("alle Modelle kommagetrennt, ohne Angabe nichts", () => {
    expect(runModelsLabel(["a", "b"])).toBe("a, b");
    expect(runModelsLabel([])).toBeUndefined();
    expect(runModelsLabel(undefined)).toBeUndefined();
  });
});
