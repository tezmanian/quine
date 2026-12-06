import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { Job } from "@factory/plugin-sdk";
import { NotFoundError } from "../src/index.js";
import { FakeClock, connect, openStorage, tempDbPath } from "./helpers.js";

const LOCK = 60_000;

describe("jobs.enqueue", () => {
  it("legt einen queued-Job mit UUID v7 und Nutzlast an", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("plan", { taskId: "t1", nested: { a: [1, 2] } });
    expect(job).toEqual({
      id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      kind: "plan",
      payload: { taskId: "t1", nested: { a: [1, 2] } },
      status: "queued",
      attempts: 0,
    });
    expect("lockedUntil" in job).toBe(false);
    expect("runAfter" in job).toBe(false);
  });

  it("speichert null und fehlende Nutzlast als null, runAfter normalisiert als ISO-Text", async () => {
    const s = await openStorage();
    expect((await s.jobs.enqueue("a", null)).payload).toBeNull();
    expect((await s.jobs.enqueue("a", undefined)).payload).toBeNull();
    const delayed = await s.jobs.enqueue("a", 1, { runAfter: "2026-12-06T12:00:00+02:00" });
    expect(delayed.runAfter).toBe("2026-12-06T10:00:00.000Z");
    await expect(s.jobs.enqueue("a", 1, { runAfter: "morgen" })).rejects.toThrow(RangeError);
  });
});

describe("jobs.claim", () => {
  it("vergibt den ältesten fälligen Job zuerst und sperrt ihn", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const a = await s.jobs.enqueue("work", "a");
    clock.advance(10);
    const b = await s.jobs.enqueue("work", "b");
    clock.advance(10);

    const first = await s.jobs.claim(["work"], LOCK);
    expect(first).toEqual({ ...a, status: "locked", attempts: 1, lockedUntil: clock.iso(LOCK) });
    const second = await s.jobs.claim(["work"], LOCK);
    expect(second?.id).toBe(b.id);
    expect(await s.jobs.claim(["work"], LOCK)).toBeUndefined(); // beide gesperrt
  });

  it("gleicher Zeitstempel: Einfügereihenfolge entscheidet", async () => {
    const s = await openStorage({ now: new FakeClock().now });
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await s.jobs.enqueue("w", i)).id);
    const claimed: string[] = [];
    for (let i = 0; i < 5; i++) claimed.push((await s.jobs.claim(["w"], LOCK))!.id);
    expect(claimed).toEqual(ids);
  });

  it("beachtet die Art der Jobs; leere Liste ergibt nichts", async () => {
    const s = await openStorage();
    await s.jobs.enqueue("plan", 1);
    const build = await s.jobs.enqueue("build", 2);
    expect(await s.jobs.claim([], LOCK)).toBeUndefined();
    expect(await s.jobs.claim(["review"], LOCK)).toBeUndefined();
    expect((await s.jobs.claim(["build", "review"], LOCK))?.id).toBe(build.id);
  });

  it("überspringt Jobs mit runAfter in der Zukunft, bis die Zeit erreicht ist (inklusive Grenze)", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const later = await s.jobs.enqueue("w", "später", { runAfter: clock.iso(5_000) });
    const now = await s.jobs.enqueue("w", "jetzt");
    expect((await s.jobs.claim(["w"], LOCK))?.id).toBe(now.id);
    expect(await s.jobs.claim(["w"], LOCK)).toBeUndefined();
    clock.advance(4_999);
    expect(await s.jobs.claim(["w"], LOCK)).toBeUndefined();
    clock.advance(1);
    expect((await s.jobs.claim(["w"], LOCK))?.id).toBe(later.id);
  });

  it("vergibt Jobs mit abgelaufener Sperre neu und zählt die Versuche", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    const first = await s.jobs.claim(["w"], 1_000);
    expect(first?.attempts).toBe(1);

    clock.advance(999);
    expect(await s.jobs.claim(["w"], 1_000)).toBeUndefined(); // Sperre gilt noch
    clock.advance(1); // genau lockedUntil: abgelaufen
    const second = await s.jobs.claim(["w"], 5_000);
    expect(second).toEqual({ ...job, status: "locked", attempts: 2, lockedUntil: clock.iso(5_000) });

    clock.advance(5_000);
    expect((await s.jobs.claim(["w"], 1_000))?.attempts).toBe(3);
  });

  it("vergibt erledigte und endgültig fehlgeschlagene Jobs nie wieder", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const a = await s.jobs.enqueue("w", "a");
    const b = await s.jobs.enqueue("w", "b");
    await s.jobs.claim(["w"], 1_000);
    await s.jobs.claim(["w"], 1_000);
    await s.jobs.complete(a.id);
    await s.jobs.fail(b.id, "kaputt");
    clock.advance(1_000_000);
    expect(await s.jobs.claim(["w"], 1_000)).toBeUndefined();
  });

  it("lehnt ungültige Sperrdauer ab", async () => {
    const s = await openStorage();
    await expect(s.jobs.claim(["w"], 0)).rejects.toThrow(RangeError);
    await expect(s.jobs.claim(["w"], -5)).rejects.toThrow(RangeError);
    await expect(s.jobs.claim(["w"], Number.NaN)).rejects.toThrow(RangeError);
  });

  describe("gleichzeitige Aufrufe", () => {
    it("zehn parallele claim-Aufrufe vergeben jeden von zehn Jobs genau einmal", async () => {
      const s = await openStorage();
      const queued = await Promise.all(Array.from({ length: 10 }, (_, i) => s.jobs.enqueue("w", i)));
      const claimed = await Promise.all(Array.from({ length: 10 }, () => s.jobs.claim(["w"], LOCK)));
      const ids = claimed.map((j) => j?.id);
      expect(ids.every((id) => id !== undefined)).toBe(true);
      expect(new Set(ids).size).toBe(10);
      expect([...ids].sort()).toEqual(queued.map((j) => j.id).sort());
      expect(await s.jobs.claim(["w"], LOCK)).toBeUndefined();
    });

    it("zehn Aufrufe auf fünf Jobs: genau fünf Treffer, keine Doppelvergabe", async () => {
      const s = await openStorage();
      for (let i = 0; i < 5; i++) await s.jobs.enqueue("w", i);
      const claimed = await Promise.all(Array.from({ length: 10 }, () => s.jobs.claim(["w"], LOCK)));
      const hits = claimed.filter((j): j is Job => j !== undefined);
      expect(hits).toHaveLength(5);
      expect(new Set(hits.map((j) => j.id)).size).toBe(5);
      expect(hits.every((j) => j.attempts === 1)).toBe(true);
    });

    it("zehn Verbindungen auf dieselbe Datei (wie Server-Prozesse): jeder Job genau einmal", async () => {
      const path = tempDbPath();
      const first = await openStorage({ path });
      const queued = await Promise.all(Array.from({ length: 10 }, (_, i) => first.jobs.enqueue("w", i)));
      const connections = [first, ...Array.from({ length: 9 }, () => connect({ path }))];
      const claimed = await Promise.all(connections.map((c) => c.jobs.claim(["w"], LOCK)));
      const ids = claimed.map((j) => j?.id);
      expect(ids.every((id) => id !== undefined)).toBe(true);
      expect([...ids].sort()).toEqual(queued.map((j) => j.id).sort());
    });

    it("ein Schreiber mit offener Transaktion blockiert claim einer anderen Verbindung, bis er fertig ist", async () => {
      const path = tempDbPath();
      const a = await openStorage({ path });
      const b = connect({ path, busyTimeoutMs: 50 });
      const job = await a.jobs.enqueue("w", 1);

      // Verbindung A hält die Schreibsperre; B bekommt nach der Wartezeit SQLITE_BUSY statt eines Jobs.
      const raw = new Database(path);
      raw.exec("BEGIN IMMEDIATE");
      await expect(b.jobs.claim(["w"], LOCK)).rejects.toThrow(/locked|busy/i);
      raw.exec("ROLLBACK");
      raw.close();
      // Nichts ging verloren: der Job ist weiter queued und wird jetzt vergeben.
      expect((await b.jobs.claim(["w"], LOCK))?.id).toBe(job.id);
    });
  });
});

describe("jobs.complete", () => {
  it("setzt done, löscht die Sperre und ist wiederholbar", async () => {
    const path = tempDbPath();
    const s = await openStorage({ path });
    const job = await s.jobs.enqueue("w", 1);
    await s.jobs.claim(["w"], LOCK);
    await s.jobs.complete(job.id);
    await s.jobs.complete(job.id);
    const raw = new Database(path, { readonly: true });
    expect(raw.prepare("select status, locked_until, attempts from jobs").get()).toEqual({
      status: "done",
      locked_until: null,
      attempts: 1,
    });
    raw.close();
  });

  it("unbekannte ID: Fehler", async () => {
    const s = await openStorage();
    await expect(s.jobs.complete("gibt-es-nicht")).rejects.toBeInstanceOf(NotFoundError);
    await expect(s.jobs.fail("gibt-es-nicht", "x")).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe("jobs.fail", () => {
  it("ohne retryAfter: endgültig failed, Fehlermeldung gespeichert", async () => {
    const path = tempDbPath();
    const s = await openStorage({ path });
    const job = await s.jobs.enqueue("w", 1);
    await s.jobs.claim(["w"], LOCK);
    await s.jobs.fail(job.id, "Docker nicht erreichbar");
    const raw = new Database(path, { readonly: true });
    expect(raw.prepare("select status, locked_until, last_error from jobs").get()).toEqual({
      status: "failed",
      locked_until: null,
      last_error: "Docker nicht erreichbar",
    });
    raw.close();
  });

  it("mit retryAfter: wieder queued, aber erst ab retryAfter fällig; Versuche bleiben erhalten", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", { n: 1 });
    expect((await s.jobs.claim(["w"], LOCK))?.attempts).toBe(1);

    await s.jobs.fail(job.id, "Limit erreicht", clock.iso(30_000));
    expect(await s.jobs.claim(["w"], LOCK)).toBeUndefined(); // noch nicht fällig
    clock.advance(29_999);
    expect(await s.jobs.claim(["w"], LOCK)).toBeUndefined();
    clock.advance(1);
    const again = await s.jobs.claim(["w"], LOCK);
    expect(again).toEqual({
      id: job.id,
      kind: "w",
      payload: { n: 1 },
      status: "locked",
      attempts: 2,
      lockedUntil: clock.iso(LOCK),
      runAfter: clock.iso(0),
    });
  });

  it("retryAfter in der Vergangenheit: sofort wieder fällig; ungültiges retryAfter: Fehler ohne Änderung", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    await s.jobs.claim(["w"], LOCK);
    await expect(s.jobs.fail(job.id, "x", "irgendwann")).rejects.toThrow(RangeError);
    await s.jobs.fail(job.id, "x", clock.iso(-1));
    expect((await s.jobs.claim(["w"], LOCK))?.attempts).toBe(2);
  });

  it("ein fehlgeschlagener Versuch mit retryAfter überholt ältere, noch nicht gesperrte Jobs nicht, wenn er später fällig wird", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const old = await s.jobs.enqueue("w", "alt");
    clock.advance(10);
    const young = await s.jobs.enqueue("w", "jung");
    await s.jobs.claim(["w"], LOCK); // alt
    await s.jobs.fail(old.id, "nochmal", clock.iso(100));
    expect((await s.jobs.claim(["w"], LOCK))?.id).toBe(young.id);
    clock.advance(100);
    expect((await s.jobs.claim(["w"], LOCK))?.id).toBe(old.id);
  });
});
