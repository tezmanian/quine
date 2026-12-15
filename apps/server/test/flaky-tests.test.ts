import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FlakyTests } from "../src/flaky-tests.js";
import { silentLogger } from "../src/log.js";

const make = (dir: string, clock: { t: number }) => new FlakyTests({ dataDir: dir, now: () => new Date(clock.t), log: silentLogger });

describe("bekannte Wackler", () => {
  it("zählt, merkt erstes und letztes Auftreten, sortiert nach Zähler", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flaky-"));
    const clock = { t: Date.parse("2026-12-10T10:00:00Z") };
    const f = make(dir, clock);
    await f.record("p1", ["a", "b", "a"]); // doppelter Name im selben Aufruf: einmal
    clock.t += 60_000;
    await f.record("p1", ["b"]);
    await f.record("p2", ["x"]);
    expect(await f.list("p1")).toEqual([
      { name: "b", firstSeen: "2026-12-10T10:00:00.000Z", lastSeen: "2026-12-10T10:01:00.000Z", count: 2 },
      { name: "a", firstSeen: "2026-12-10T10:00:00.000Z", lastSeen: "2026-12-10T10:00:00.000Z", count: 1 },
    ]);
    expect((await f.list("p2")).map((e) => e.name)).toEqual(["x"]);
    expect(await f.list("leer")).toEqual([]);
  });

  it("bleibt über einen Neustart erhalten", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flaky-"));
    const clock = { t: 1_800_000_000_000 };
    await make(dir, clock).record("p", ["a"]);
    const again = make(dir, clock);
    await again.record("p", ["a"]);
    expect((await make(dir, clock).list("p"))[0]?.count).toBe(2);
    expect(JSON.parse(readFileSync(join(dir, "flaky.json"), "utf8")).projects.p).toHaveLength(1);
  });

  it("eine kaputte Datei gilt als leer und wird beim nächsten Eintrag ersetzt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flaky-"));
    writeFileSync(join(dir, "flaky.json"), "{ kaputt");
    const f = make(dir, { t: 1_800_000_000_000 });
    expect(await f.list("p")).toEqual([]);
    await f.record("p", ["a"]);
    expect((await make(dir, { t: 0 }).list("p")).map((e) => e.name)).toEqual(["a"]);
  });

  it("Zeilenumbrüche im Namen entfallen; leere Namen werden ignoriert", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flaky-"));
    const f = make(dir, { t: 1_800_000_000_000 });
    await f.record("p", ["a\nb", ""]);
    expect((await f.list("p")).map((e) => e.name)).toEqual(["a b"]);
  });

  it("Testnamen: eine Zeile, ohne Steuerzeichen und Token-Muster, gekürzt; die Liste bleibt begrenzt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "flaky-"));
    const clock = { t: 1_800_000_000_000 };
    const f = make(dir, clock);
    const fake = ["gh", "p_", "C".repeat(24)].join("");
    await f.record("p", [`e2e/a.spec.ts:1 › Test\n\u0007${fake} ${"x".repeat(400)}`]);
    const [entry] = await f.list("p");
    expect(entry?.name.length).toBeLessThanOrEqual(200);
    expect(entry?.name).not.toMatch(/[\n\u0007]/);
    expect(entry?.name).not.toContain(fake);
    for (let i = 0; i < 520; i++) {
      clock.t += 1000;
      await f.record("p", [`t.test.ts › Test ${i}`]);
    }
    expect(await f.list("p")).toHaveLength(500);
  });
});
