import { describe, expect, it } from "vitest";
import type { NotificationMessage } from "../src/notification-format.js";
import { inQuiet, minutesOfDay, NotificationThrottle, QuietBuffer, THROTTLE_MS } from "../src/notification-throttle.js";

const clock = (iso: string) => {
  let t = Date.parse(iso);
  return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
};

describe("Drosselung", () => {
  it("höchstens eine Nachricht je Aufgabe und Ereignis in 10 Minuten, danach wieder", () => {
    const c = clock("2026-12-12T10:00:00Z");
    const th = new NotificationThrottle(c.now);
    expect(th.attempt("p|t|task1|run-failed")).toEqual({ send: true, more: 0 });
    c.advance(THROTTLE_MS - 1);
    expect(th.attempt("p|t|task1|run-failed").send).toBe(false);
    c.advance(1);
    expect(th.attempt("p|t|task1|run-failed").send).toBe(true);
  });

  it("andere Aufgabe, anderes Ereignis und anderes Ziel sind unabhängig", () => {
    const th = new NotificationThrottle(clock("2026-12-12T10:00:00Z").now);
    expect(th.attempt("p|t|task1|run-failed").send).toBe(true);
    expect(th.attempt("p|t|task2|run-failed").send).toBe(true);
    expect(th.attempt("p|t|task1|merged").send).toBe(true);
    expect(th.attempt("p|u|task1|run-failed").send).toBe(true);
    expect(th.attempt("q|t|task1|run-failed").send).toBe(true);
  });

  it("zählt unterdrückte Nachrichten und nennt sie bei der nächsten gesendeten („+N weitere“)", () => {
    const c = clock("2026-12-12T10:00:00Z");
    const th = new NotificationThrottle(c.now);
    th.attempt("k");
    for (let i = 0; i < 3; i++) {
      c.advance(60_000);
      expect(th.attempt("k").send).toBe(false);
    }
    c.advance(THROTTLE_MS);
    expect(th.attempt("k")).toEqual({ send: true, more: 3 });
    c.advance(THROTTLE_MS);
    expect(th.attempt("k")).toEqual({ send: true, more: 0 });
  });

  it("räumt alte Schlüssel auf", () => {
    const c = clock("2026-12-12T10:00:00Z");
    const th = new NotificationThrottle(c.now);
    for (let i = 0; i < 300; i++) th.attempt(`k${i}`);
    c.advance(3 * THROTTLE_MS);
    th.attempt("neu");
    expect(th.size()).toBeLessThan(10);
  });
});

describe("Ruhezeit", () => {
  const night = { from: "22:00", to: "07:00", tz: "Europe/Berlin" };
  it("reicht über Mitternacht (Winterzeit: Berlin = UTC+1)", () => {
    expect(inQuiet(night, new Date("2026-12-12T21:00:00Z"))).toBe(true); // 22:00 Berlin
    expect(inQuiet(night, new Date("2026-12-12T20:59:00Z"))).toBe(false); // 21:59
    expect(inQuiet(night, new Date("2026-12-12T23:30:00Z"))).toBe(true); // 00:30
    expect(inQuiet(night, new Date("2026-12-13T05:59:00Z"))).toBe(true); // 06:59
    expect(inQuiet(night, new Date("2026-12-13T06:00:00Z"))).toBe(false); // 07:00
    expect(inQuiet(night, new Date("2026-12-12T12:00:00Z"))).toBe(false);
  });
  it("Fenster am selben Tag, gleiche Zeiten = keine Ruhezeit, ohne Angabe nie", () => {
    const day = { from: "12:00", to: "13:00", tz: "UTC" };
    expect(inQuiet(day, new Date("2026-12-12T12:30:00Z"))).toBe(true);
    expect(inQuiet(day, new Date("2026-12-12T13:00:00Z"))).toBe(false);
    expect(inQuiet({ from: "08:00", to: "08:00", tz: "UTC" }, new Date("2026-12-12T08:00:00Z"))).toBe(false);
    expect(inQuiet(undefined, new Date())).toBe(false);
  });
  it("die Zeitzone zählt, nicht die des Servers", () => {
    expect(minutesOfDay(new Date("2026-12-12T12:00:00Z"), "Asia/Tokyo")).toBe(21 * 60);
    expect(minutesOfDay(new Date("2026-12-12T00:05:00Z"), "UTC")).toBe(5);
  });
  it("sammelt je Schlüssel, begrenzt und nimmt heraus", () => {
    const b = new QuietBuffer();
    const m: NotificationMessage = { event: "merged", projectId: "p", title: "t", text: "x" };
    for (let i = 0; i < 105; i++) b.add("p|t", m);
    expect(b.keys()).toEqual(["p|t"]);
    const out = b.take("p|t");
    expect(out.messages).toHaveLength(100);
    expect(out.overflow).toBe(5);
    expect(b.take("p|t")).toEqual({ messages: [], overflow: 0 });
  });
});
