import { describe, expect, it } from "vitest";
import { SESSION_ENDED_CODE, STABLE_MS, afterClose, backoffMs, shouldStopOnTicketStatus } from "@/lib/events-retry";

describe("Wiederholung der Live-Verbindung", () => {
  it("401 beim Ticket beendet die Wiederholung, andere Fehler nicht", () => {
    expect(shouldStopOnTicketStatus(401)).toBe(true);
    for (const status of [403, 500, 502, 0]) expect(shouldStopOnTicketStatus(status)).toBe(false);
  });

  it("Backoff wächst 1, 2, 4 … bis höchstens 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 50].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
  });

  it("Netzfehler und normales Schließen: Wartezeit wächst mit jedem Versuch", () => {
    let attempt = 0;
    const delays: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const next = afterClose({ code: 1006, attempt, livedMs: 0 });
      delays.push(next.delayMs);
      attempt = next.attempt;
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000]);
  });

  it("Close 4401: zuerst feste kurze Wartezeit (neues Ticket entscheidet), dann wächst sie", () => {
    let attempt = 0;
    const delays: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const next = afterClose({ code: SESSION_ENDED_CODE, attempt, livedMs: 100 });
      delays.push(next.delayMs);
      attempt = next.attempt;
    }
    expect(delays.slice(0, 3)).toEqual([1000, 1000, 1000]);
    expect(delays[5]).toBeGreaterThan(1000);
  });

  it("nie eine Wartezeit von 0: auch ein Server, der sofort wieder schließt, löst keinen Sturm aus", () => {
    for (const code of [1000, 1006, SESSION_ENDED_CODE]) {
      let attempt = 0;
      for (let i = 0; i < 100; i += 1) {
        const next = afterClose({ code, attempt, livedMs: 0 });
        expect(next.delayMs).toBeGreaterThanOrEqual(1000);
        attempt = next.attempt;
      }
    }
  });

  it("eine stabile Verbindung (>= 10 s) setzt den Zähler zurück", () => {
    const next = afterClose({ code: 1006, attempt: 5, livedMs: STABLE_MS });
    expect(next).toEqual({ attempt: 1, delayMs: 1000 });
  });
});
