import { mkdtemp, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HISTORY_DAYS, MAX_BASELINES, QualityStore } from "../src/quality-store.js";
import { silentLogger } from "../src/log.js";

const mk = async (start = "2026-12-12T10:00:00Z") => {
  const dataDir = await mkdtemp(join(tmpdir(), "qstore-"));
  let now = new Date(start);
  const store = new QualityStore({ dataDir, log: silentLogger, now: () => now });
  return { store, dataDir, set: (iso: string) => (now = new Date(iso)) };
};
const result = (head: string, status: "green" | "red" = "green") => ({ head, at: "2026-12-12T10:00:00Z", projectId: "p", measures: [], checks: [{ id: "lint" as const, level: "warn" as const, status }] });

describe("QualityStore", () => {
  it("schreibt atomar (keine Temp-Datei bleibt) und liest wieder", async () => {
    const { store, dataDir } = await mk();
    await store.saveResult("t", result("a"));
    expect((await readdir(dataDir)).sort()).toEqual(["quality.json"]);
    const again = new QualityStore({ dataDir, log: silentLogger, now: () => new Date() });
    expect((await again.result("t", "a"))?.head).toBe("a");
  });

  it("begrenzt die Basis auf 50 Stände, die ältesten fallen heraus", async () => {
    const { store } = await mk();
    for (let i = 0; i < MAX_BASELINES + 5; i++) await store.addBaseline("p", { sha: `s${i}`, at: "x", measures: [] });
    const all = await store.baselines("p");
    expect(all).toHaveLength(MAX_BASELINES);
    expect(all[0]?.sha).toBe("s5");
    expect((await store.latestBaseline("p"))?.sha).toBe(`s${MAX_BASELINES + 4}`);
  });

  it("Verlauf: 30 Tage, ältere Tage werden gelöscht", async () => {
    const { store, set } = await mk("2026-10-01T10:00:00Z");
    await store.saveResult("t", result("a", "red"));
    set("2026-12-12T10:00:00Z");
    await store.saveResult("t", result("b", "green"));
    const days = await store.history("p");
    expect(days).toEqual([{ date: "2026-12-12", health: 100 }]);
    expect(HISTORY_DAYS).toBe(30);
  });

  it("kaputte Datei: nichts gemerkt, kein Fehler", async () => {
    const { store, dataDir } = await mk();
    await writeFile(join(dataDir, "quality.json"), "{kaputt", "utf8");
    expect(await store.latestBaseline("p")).toBeUndefined();
    await store.saveResult("t", result("a"));
    expect(JSON.parse(await readFile(join(dataDir, "quality.json"), "utf8")).results.t.a.head).toBe("a");
  });

  it("Ergebnis desselben Kopfes ersetzt das alte und behält den Kommentar-Merker", async () => {
    const { store } = await mk();
    await store.saveResult("t", result("a"));
    await store.markCommented("t", "a");
    await store.saveResult("t", result("a", "red"));
    expect((await store.result("t", "a"))?.commented).toBe(true);
  });
});
