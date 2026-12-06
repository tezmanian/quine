import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import type { Job } from "@quine/plugin-sdk";
import { LockLostError, NotFoundError } from "../src/index.js";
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
    expect(first).toEqual({ ...a, status: "locked", attempts: 1, lockedUntil: clock.iso(LOCK), lockToken: expect.any(String) });
    expect(first?.lockToken?.length).toBeGreaterThan(8);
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
    expect(second).toEqual({ ...job, status: "locked", attempts: 2, lockedUntil: clock.iso(5_000), lockToken: expect.any(String) });
    expect(second?.lockToken).not.toBe(first?.lockToken); // neue Vergabe, neuer Token

    clock.advance(5_000);
    expect((await s.jobs.claim(["w"], 1_000))?.attempts).toBe(3);
  });

  it("vergibt erledigte und endgültig fehlgeschlagene Jobs nie wieder", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const a = await s.jobs.enqueue("w", "a");
    const b = await s.jobs.enqueue("w", "b");
    const ca = await s.jobs.claim(["w"], 1_000);
    const cb = await s.jobs.claim(["w"], 1_000);
    expect([ca?.id, cb?.id]).toEqual([a.id, b.id]);
    await s.jobs.complete(a.id, ca!.lockToken!);
    await s.jobs.fail(b.id, cb!.lockToken!, "kaputt");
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
  it("mit richtigem Token: done, Sperre und Token gelöscht; ein zweiter Aufruf wird abgewiesen", async () => {
    const path = tempDbPath();
    const s = await openStorage({ path });
    const job = await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], LOCK);
    await s.jobs.complete(job.id, claimed!.lockToken!);
    const raw = new Database(path, { readonly: true });
    expect(raw.prepare("select status, locked_until, lock_token, attempts from jobs").get()).toEqual({
      status: "done",
      locked_until: null,
      lock_token: null,
      attempts: 1,
    });
    raw.close();
    // Nicht mehr gesperrt: derselbe Token gilt nicht noch einmal.
    await expect(s.jobs.complete(job.id, claimed!.lockToken!)).rejects.toBeInstanceOf(LockLostError);
  });

  it("unbekannte ID: NotFoundError", async () => {
    const s = await openStorage();
    await expect(s.jobs.complete("gibt-es-nicht", "token")).rejects.toBeInstanceOf(NotFoundError);
    await expect(s.jobs.fail("gibt-es-nicht", "token", "x")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("falscher Token und nicht gesperrter Job: LockLostError mit Job-ID, nichts ändert sich", async () => {
    const s = await openStorage();
    const job = await s.jobs.enqueue("w", 1);
    // noch nicht vergeben (queued, kein Token)
    await expect(s.jobs.complete(job.id, "geraten")).rejects.toMatchObject({ name: "LockLostError", jobId: job.id });
    const claimed = await s.jobs.claim(["w"], LOCK);
    await expect(s.jobs.complete(job.id, "geraten")).rejects.toBeInstanceOf(LockLostError);
    await expect(s.jobs.fail(job.id, "geraten", "x")).rejects.toBeInstanceOf(LockLostError);
    await expect(s.jobs.complete(job.id, "")).rejects.toBeInstanceOf(LockLostError);
    // Der Job gehört weiter dem Inhaber: Token und Sperre unverändert, kein lastError.
    await s.transaction(async (tx) => {
      expect(await tx.jobs.claim(["w"], LOCK)).toBeUndefined();
    });
    await s.jobs.complete(job.id, claimed!.lockToken!); // richtiger Token klappt weiterhin
  });

  it("nach abgelaufener Sperre und neuer Vergabe wird der alte Token abgewiesen, der Job bleibt beim neuen Inhaber", async () => {
    const path = tempDbPath();
    const clock = new FakeClock();
    const s = await openStorage({ path, now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    const old = await s.jobs.claim(["w"], 1_000);
    clock.advance(1_000);
    const current = await s.jobs.claim(["w"], 60_000);
    expect(current?.id).toBe(job.id);
    expect(current?.lockToken).not.toBe(old?.lockToken);

    const error: unknown = await s.jobs.complete(job.id, old!.lockToken!).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LockLostError);
    expect((error as LockLostError).jobId).toBe(job.id);
    await expect(s.jobs.fail(job.id, old!.lockToken!, "zu spät")).rejects.toBeInstanceOf(LockLostError);
    await expect(s.jobs.fail(job.id, old!.lockToken!, "zu spät", clock.iso())).rejects.toBeInstanceOf(LockLostError);

    const raw = new Database(path, { readonly: true });
    expect(raw.prepare("select status, lock_token, attempts, last_error from jobs").get()).toEqual({
      status: "locked",
      lock_token: current!.lockToken,
      attempts: 2,
      last_error: null,
    });
    raw.close();

    await s.jobs.complete(job.id, current!.lockToken!); // der neue Inhaber schließt ab
    const done = new Database(path, { readonly: true });
    expect(done.prepare("select status, lock_token from jobs").get()).toEqual({ status: "done", lock_token: null });
    done.close();
  });

  it("Token sind pro Vergabe verschieden und gelten nur für ihren Job", async () => {
    const s = await openStorage();
    const a = await s.jobs.enqueue("w", "a");
    const b = await s.jobs.enqueue("w", "b");
    const ca = await s.jobs.claim(["w"], LOCK);
    const cb = await s.jobs.claim(["w"], LOCK);
    expect(ca?.lockToken).not.toBe(cb?.lockToken);
    await expect(s.jobs.complete(a.id, cb!.lockToken!)).rejects.toBeInstanceOf(LockLostError);
    await expect(s.jobs.complete(b.id, ca!.lockToken!)).rejects.toBeInstanceOf(LockLostError);
    await s.jobs.complete(a.id, ca!.lockToken!);
    await s.jobs.complete(b.id, cb!.lockToken!);
  });
});

describe("jobs.fail", () => {
  it("ohne retryAfter: endgültig failed, Fehlermeldung gespeichert", async () => {
    const path = tempDbPath();
    const s = await openStorage({ path });
    const job = await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], LOCK);
    await s.jobs.fail(job.id, claimed!.lockToken!, "Docker nicht erreichbar");
    const raw = new Database(path, { readonly: true });
    expect(raw.prepare("select status, locked_until, lock_token, last_error from jobs").get()).toEqual({
      status: "failed",
      locked_until: null,
      lock_token: null,
      last_error: "Docker nicht erreichbar",
    });
    raw.close();
    await expect(s.jobs.fail(job.id, claimed!.lockToken!, "nochmal")).rejects.toBeInstanceOf(LockLostError);
  });

  it("mit retryAfter: wieder queued, aber erst ab retryAfter fällig; Versuche bleiben erhalten", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", { n: 1 });
    const first = await s.jobs.claim(["w"], LOCK);
    expect(first?.attempts).toBe(1);
    expect("lastError" in first!).toBe(false);

    await s.jobs.fail(job.id, first!.lockToken!, "Limit erreicht", clock.iso(30_000));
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
      lockToken: expect.any(String),
      runAfter: clock.iso(0),
      lastError: "Limit erreicht", // bleibt nach der Neuvergabe lesbar
    });
    expect(again?.lockToken).not.toBe(first?.lockToken);
    // Der Token der ersten Vergabe gilt nach fail() nicht mehr.
    await expect(s.jobs.complete(job.id, first!.lockToken!)).rejects.toBeInstanceOf(LockLostError);
  });

  it("lastError ist nach fail lesbar, auch bei endgültigem Fehlschlag (über die Transaktion gesehen)", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], LOCK);
    await s.jobs.fail(job.id, claimed!.lockToken!, "erster Fehler", clock.iso());
    const second = await s.jobs.claim(["w"], LOCK);
    expect(second?.lastError).toBe("erster Fehler");
    await s.jobs.fail(job.id, second!.lockToken!, "zweiter Fehler", clock.iso());
    expect((await s.jobs.claim(["w"], LOCK))?.lastError).toBe("zweiter Fehler");
  });

  it("retryAfter in der Vergangenheit: sofort wieder fällig; ungültiges retryAfter: Fehler ohne Änderung", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], LOCK);
    await expect(s.jobs.fail(job.id, claimed!.lockToken!, "x", "irgendwann")).rejects.toThrow(RangeError);
    await s.jobs.fail(job.id, claimed!.lockToken!, "x", clock.iso(-1)); // nach dem Fehler noch gesperrt: Token gilt
    expect(claimed!.lockToken).toBeTruthy();
    expect((await s.jobs.claim(["w"], LOCK))?.attempts).toBe(2);
  });

  it("ein fehlgeschlagener Versuch mit retryAfter überholt ältere, noch nicht gesperrte Jobs nicht, wenn er später fällig wird", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const old = await s.jobs.enqueue("w", "alt");
    clock.advance(10);
    const young = await s.jobs.enqueue("w", "jung");
    const oldClaim = await s.jobs.claim(["w"], LOCK); // alt
    await s.jobs.fail(old.id, oldClaim!.lockToken!, "nochmal", clock.iso(100));
    expect((await s.jobs.claim(["w"], LOCK))?.id).toBe(young.id);
    clock.advance(100);
    expect((await s.jobs.claim(["w"], LOCK))?.id).toBe(old.id);
  });
});

describe("jobs.get", () => {
  it("liefert den Job in jedem Zustand samt Token, Versuchen und Fehlermeldung; unbekannte ID: undefined", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", { runId: "r1" });
    expect(await s.jobs.get(job.id)).toEqual(job);
    expect(await s.jobs.get("gibt-es-nicht")).toBeUndefined();

    const claimed = await s.jobs.claim(["w"], LOCK);
    expect(await s.jobs.get(job.id)).toEqual(claimed);
    expect((await s.jobs.get(job.id))?.lockToken).toBe(claimed?.lockToken);

    await s.jobs.fail(job.id, claimed!.lockToken!, "kaputt", clock.iso(1_000));
    expect(await s.jobs.get(job.id)).toEqual({
      id: job.id,
      kind: "w",
      payload: { runId: "r1" },
      status: "queued",
      attempts: 1,
      runAfter: clock.iso(1_000),
      lastError: "kaputt",
    });

    clock.advance(1_000);
    const again = await s.jobs.claim(["w"], LOCK);
    await s.jobs.complete(job.id, again!.lockToken!);
    expect(await s.jobs.get(job.id)).toMatchObject({ status: "done", attempts: 2, lastError: "kaputt" });
    expect("lockToken" in (await s.jobs.get(job.id))!).toBe(false);
  });

  it("sieht den Stand nach einem Neustart (zweite Verbindung auf dieselbe Datei)", async () => {
    const path = tempDbPath();
    const first = await openStorage({ path });
    const job = await first.jobs.enqueue("w", 1);
    const claimed = await first.jobs.claim(["w"], LOCK);
    const second = connect({ path });
    expect(await second.jobs.get(job.id)).toEqual(claimed);
  });
});

describe("jobs.extend", () => {
  it("verlängert die Sperre ab jetzt und gibt den Job zurück; Token und Versuche bleiben", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 1_000);
    clock.advance(600);
    const extended = await s.jobs.extend(job.id, claimed!.lockToken!, 1_000);
    expect(extended).toEqual({ ...claimed, lockedUntil: clock.iso(1_000) });
    expect(await s.jobs.get(job.id)).toEqual(extended);
  });

  it("eine verlängerte Sperre läuft nicht zum alten Zeitpunkt ab: kein anderer bekommt den Job", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 1_000);
    clock.advance(800);
    await s.jobs.extend(claimed!.id, claimed!.lockToken!, 1_000); // bis +1800
    clock.advance(500); // +1300: die ursprüngliche Sperre wäre abgelaufen
    expect(await s.jobs.claim(["w"], 1_000)).toBeUndefined();
    clock.advance(500); // +1800: jetzt abgelaufen
    const second = await s.jobs.claim(["w"], 1_000);
    expect(second?.attempts).toBe(2);
    expect(second?.lockToken).not.toBe(claimed?.lockToken);
  });

  it("verkürzt nie: ein kleineres lockMs lässt die spätere Frist stehen", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 10_000);
    const extended = await s.jobs.extend(claimed!.id, claimed!.lockToken!, 100);
    expect(extended.lockedUntil).toBe(clock.iso(10_000));
  });

  it("falscher Token: LockLostError mit Job-ID, Sperre unverändert", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 1_000);
    const error: unknown = await s.jobs.extend(claimed!.id, "geraten", 60_000).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(LockLostError);
    expect((error as LockLostError).jobId).toBe(claimed!.id);
    expect(await s.jobs.get(claimed!.id)).toEqual(claimed);
  });

  it("alter Token nach Neuvergabe, nicht gesperrte Jobs (queued, done, failed): LockLostError; unbekannte ID: NotFoundError", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    const job = await s.jobs.enqueue("w", 1);
    await expect(s.jobs.extend(job.id, "irgendwas", 1_000)).rejects.toBeInstanceOf(LockLostError); // noch queued

    const old = await s.jobs.claim(["w"], 1_000);
    clock.advance(1_000);
    const current = await s.jobs.claim(["w"], 1_000);
    await expect(s.jobs.extend(job.id, old!.lockToken!, 1_000)).rejects.toBeInstanceOf(LockLostError);
    await expect(s.jobs.extend(job.id, current!.lockToken!, 1_000)).resolves.toBeDefined();

    await s.jobs.complete(job.id, current!.lockToken!);
    await expect(s.jobs.extend(job.id, current!.lockToken!, 1_000)).rejects.toBeInstanceOf(LockLostError); // done

    const other = await s.jobs.enqueue("w", 2);
    const c2 = await s.jobs.claim(["w"], 1_000);
    await s.jobs.fail(other.id, c2!.lockToken!, "x");
    await expect(s.jobs.extend(other.id, c2!.lockToken!, 1_000)).rejects.toBeInstanceOf(LockLostError); // failed

    await expect(s.jobs.extend("gibt-es-nicht", "t", 1_000)).rejects.toBeInstanceOf(NotFoundError);
  });

  it("abgelaufene, aber noch nicht neu vergebene Sperre darf der Inhaber noch verlängern", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 1_000);
    clock.advance(5_000);
    const extended = await s.jobs.extend(claimed!.id, claimed!.lockToken!, 1_000);
    expect(extended.lockedUntil).toBe(clock.iso(1_000));
    expect(await s.jobs.claim(["w"], 1_000)).toBeUndefined();
  });

  it("ungültiges lockMs: RangeError", async () => {
    const s = await openStorage();
    await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 1_000);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(s.jobs.extend(claimed!.id, claimed!.lockToken!, bad)).rejects.toThrow(RangeError);
    }
  });

  it("wirkt auch in einer Transaktion und wird mit zurückgerollt", async () => {
    const clock = new FakeClock();
    const s = await openStorage({ now: clock.now });
    await s.jobs.enqueue("w", 1);
    const claimed = await s.jobs.claim(["w"], 1_000);
    await expect(
      s.transaction(async (tx) => {
        await tx.jobs.extend(claimed!.id, claimed!.lockToken!, 60_000);
        throw new Error("zurück");
      }),
    ).rejects.toThrow("zurück");
    expect((await s.jobs.get(claimed!.id))?.lockedUntil).toBe(clock.iso(1_000));
  });
});
