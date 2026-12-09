import { describe, expect, it } from "vitest";
import { createT, errorText, tOr } from "@/i18n/translate";
import { tDe, tEn } from "./helpers/i18n";

describe("t", () => {
  it("setzt Platzhalter ein", () => {
    expect(tDe("card.priority", { priority: 0 })).toBe("Prio 0");
    expect(tEn("task.createdBy", { name: "Alice", at: "x" })).toBe("Created by Alice · x");
  });

  it("Mehrzahl in beiden Sprachen", () => {
    expect(tDe("board.needsPlans", { count: 1 })).toBe("1 Plan wartet auf Freigabe");
    expect(tDe("board.needsPlans", { count: 4 })).toBe("4 Pläne warten auf Freigabe");
    expect(tEn("board.needsPlans", { count: 1 })).toBe("1 plan is waiting for approval");
    expect(tEn("board.needsPlans", { count: 4 })).toBe("4 plans are waiting for approval");
    expect(tEn("board.needsPlans", { count: 0 })).toBe("0 plans are waiting for approval");
  });

  it("Rückfall auf den Fallback-Katalog, dann auf den Schlüssel", () => {
    const t = createT("en", { a: "A" }, { a: "ignored", b: "B" });
    expect(t("a")).toBe("A");
    expect(t("b")).toBe("B");
    expect(t("c.d")).toBe("c.d");
  });

  it("unbekannter Platzhalter bleibt stehen", () => {
    expect(createT("de", { a: "Hallo {name}" })("a")).toBe("Hallo {name}");
  });

  it("Mehrzahl ohne Zahl nimmt den Schlüssel ohne Endung, sonst _other", () => {
    const t = createT("de", { x_one: "eins", x_other: "viele", y: "y" });
    expect(t("x", { count: 1 })).toBe("eins");
    expect(t("x", { count: 2 })).toBe("viele");
    expect(t("y", { count: 2 })).toBe("y");
  });
});

describe("Texte des Servers als Rückfall", () => {
  it("tOr nimmt den Server-Text ohne Schlüssel", () => {
    expect(tOr(tEn, "settings.gibt-es-nicht.label", "Deutscher Text")).toBe("Deutscher Text");
    expect(tOr(tEn, "status.running", "x")).toBe("Running");
  });

  it("errorText übersetzt bekannte Codes, sonst bleibt die Meldung", () => {
    expect(errorText({ code: "import_running", message: "Läuft" }, tEn)).toBe("An import is already running; please wait until it has finished");
    expect(errorText({ code: "import_running", message: "Läuft" }, tDe)).toBe("Es läuft schon ein Import; bitte warten, bis er fertig ist");
    expect(errorText({ code: "noch_nie_gesehen", message: "Deutsche Meldung" }, tEn)).toBe("Deutsche Meldung");
    expect(errorText(new Error("kaputt"), tEn)).toBe("kaputt");
  });
});
