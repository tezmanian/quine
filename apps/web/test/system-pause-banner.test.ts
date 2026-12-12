import { describe, expect, it } from "vitest";
import { ctxDe, ctxEn } from "./helpers/i18n";
import { pauseBanner } from "@/lib/system-pause";
import { can } from "@/lib/permissions";
import { waitReasonText } from "@/lib/wait-reason";

const pause = { paused: true, at: "2026-12-12T10:00:00.000Z", by: "Ada" };

describe("pauseBanner", () => {
  it("nicht pausiert oder Stand unbekannt (Lesefehler): kein Banner", () => {
    expect(pauseBanner(ctxDe, undefined, true)).toBeUndefined();
    expect(pauseBanner(ctxDe, { paused: false }, true)).toBeUndefined();
  });

  it("Text mit Name und Zeit in beiden Sprachen", () => {
    const de = pauseBanner(ctxDe, pause, false);
    expect(de?.text).toBe(`Pausiert von Ada seit ${ctxDe.format.dateTime(pause.at)}`);
    expect(pauseBanner(ctxEn, pause, false)?.text).toBe(`Paused by Ada since ${ctxEn.format.dateTime(pause.at)}`);
  });

  it("Grund wird angezeigt; ungültige Zeit und fehlender Name brechen nichts", () => {
    expect(pauseBanner(ctxDe, { ...pause, reason: "Wartung" }, false)?.reason).toBe("Grund: Wartung");
    expect(pauseBanner(ctxDe, { paused: true, at: "kaputt" }, false)?.text).toBe("Pausiert von – seit –");
  });

  it("nur wer pauseSystem darf, sieht „Fortsetzen“ (Admin ja, andere Rollen nein)", () => {
    const admin = { actions: { pauseSystem: true } };
    const viewer = { actions: { pauseSystem: false } };
    expect(pauseBanner(ctxDe, pause, can(admin, "pauseSystem"))?.canResume).toBe(true);
    expect(pauseBanner(ctxDe, pause, can(viewer, "pauseSystem"))?.canResume).toBe(false);
    expect(pauseBanner(ctxDe, pause, can(undefined, "pauseSystem"))?.canResume).toBe(false);
  });

  it("pauseSystem ist global: ein Projektrecht ersetzt das globale nicht", () => {
    const me = { actions: { pauseSystem: true }, projects: { p: { role: "viewer" as const, rights: [], actions: {} } } };
    expect(can(me, "pauseSystem", "p")).toBe(true);
  });
});

describe("Wartegrund „System pausiert“", () => {
  it("hat einen Text in de und en", () => {
    expect(waitReasonText(ctxDe, { code: "paused-system", params: {} })).toBe("Das System ist pausiert (keine neuen Jobs).");
    expect(waitReasonText(ctxEn, { code: "paused-system", params: {} })).toBe("The system is paused (no new jobs).");
  });
});
