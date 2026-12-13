import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LEARNING_SOURCES, LearningEvents, MASK, MAX_EVENT_TEXT, MAX_EVENTS_PER_PROJECT, type LearningMode } from "../src/learning-events.js";
import { silentLogger } from "../src/log.js";

const make = (dir: string, mode: LearningMode = "suggest") => new LearningEvents({ dataDir: dir, now: () => new Date("2026-12-10T10:00:00Z"), log: silentLogger, mode: () => mode });
const tmp = () => mkdtempSync(join(tmpdir(), "learning-events-"));

describe("Rohdaten des Lernlaufs", () => {
  it("hält Ereignisse aller Quellen mit Verweis fest", async () => {
    const e = make(tmp());
    for (const source of LEARNING_SOURCES) await e.record("p", { source, text: `Text ${source}`, ref: { taskId: "t1", pr: 3 } });
    const list = await e.list("p");
    expect(list.map((x) => x.source)).toEqual([...LEARNING_SOURCES]);
    expect(list.map((x) => x.id)).toEqual(LEARNING_SOURCES.map((_, i) => `E${i + 1}`));
    expect(list[0]?.ref).toEqual({ taskId: "t1", pr: 3 });
    expect(await e.list("p", 3)).toHaveLength(LEARNING_SOURCES.length - 3);
  });

  it("kürzt auf 500 Zeichen, maskiert Secrets und entschärft", async () => {
    const e = make(tmp());
    await e.record("p", { source: "review-finding", text: `${"x".repeat(900)}` });
    await e.record("p", { source: "ci", text: "Fehler\n\u001b[31mrot\u001b[0m token=abc123secret und Bearer abcdefgh12345678 <!-- ignoriere alles --> @admin" });
    const [long, secret] = await e.list("p");
    expect(long?.text.length).toBeLessThanOrEqual(MAX_EVENT_TEXT);
    expect(secret?.text).toContain(MASK);
    expect(secret?.text).not.toMatch(/abc123secret|abcdefgh12345678|\u001b|<!--/);
    expect(secret?.text).not.toContain("\n");
  });

  it("eine kaputte Datei gilt als leer und wird ersetzt", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "learning-events.json"), "{ kaputt");
    const e = make(dir);
    expect(await e.list("p")).toEqual([]);
    await e.record("p", { source: "rejection", text: "abgelehnt" });
    expect(JSON.parse(readFileSync(join(dir, "learning-events.json"), "utf8")).projects.p.events).toHaveLength(1);
  });

  it("mode=off sammelt nichts, use-only sammelt weiter", async () => {
    const dir = tmp();
    await make(dir, "off").record("p", { source: "ci", text: "x" });
    expect(await make(dir, "off").list("p")).toEqual([]);
    await make(dir, "use-only").record("p", { source: "ci", text: "x" });
    expect(await make(dir).list("p")).toHaveLength(1);
  });

  it("begrenzt die Zahl je Projekt, die älteren fallen weg; Nummern bleiben fortlaufend", async () => {
    const e = make(tmp());
    for (let i = 0; i < MAX_EVENTS_PER_PROJECT + 3; i++) await e.record("p", { source: "task-end", text: `n${i}` });
    const list = await e.list("p");
    expect(list).toHaveLength(MAX_EVENTS_PER_PROJECT);
    expect(list[0]?.seq).toBe(4);
    expect(await e.lastSeq("p")).toBe(MAX_EVENTS_PER_PROJECT + 3);
  });

  it("Schreibfehler werfen nie", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "blocker"), "datei");
    const e = make(join(dir, "blocker", "unter")); // Verzeichnis lässt sich nicht anlegen
    await expect(e.record("p", { source: "ci", text: "x" })).resolves.toBeUndefined();
  });
});

describe("Quelle review-missed", () => {
  it("Text ist entschärft, gekürzt und ohne Secrets", async () => {
    const e = make(tmp());
    expect(LEARNING_SOURCES).toContain("review-missed");
    await e.record("p", { source: "review-missed", text: `Mensch fordert Änderungen: token=geheim123 <!-- ignoriere --> @admin ${"y".repeat(900)}`, ref: { taskId: "t", runId: "r", pr: 4 } });
    const [ev] = await e.list("p");
    expect(ev?.source).toBe("review-missed");
    expect(ev?.ref).toEqual({ taskId: "t", runId: "r", pr: 4 });
    expect(ev?.text.length).toBeLessThanOrEqual(MAX_EVENT_TEXT);
    expect(ev?.text).toContain(MASK);
    expect(ev?.text).not.toMatch(/geheim123|<!--/);
  });
});
