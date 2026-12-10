import { describe, expect, it } from "vitest";
import { formatRunLog, logFileName } from "../src/run-log-text.js";
import { createApp } from "../src/app.js";
import { setup, type Harness } from "./helpers.js";

async function withRun(): Promise<{ h: Harness; runId: string; taskId: string }> {
  const h = await setup({ config: { lockMs: 60_000 } });
  const p = await h.project();
  const t = await h.task(p.id);
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein build-Job");
  return { h, runId: claim.run.id, taskId: t.id };
}

describe("GET /api/runs/:id/log", () => {
  it("liefert Zeitstempel, Phase, Art und Text je Ereignis als Textdatei", async () => {
    const { h, runId, taskId } = await withRun();
    h.quine.history.append(runId, { type: "message", text: "Hallo\nzweite Zeile" }, { seq: 1, at: "2026-12-09T10:00:00.000Z" });
    h.quine.history.append(runId, { type: "file_change", path: "a.ts" }, { seq: 2, at: "2026-12-09T10:00:01.000Z" });
    const res = { res: await createApp(h.quine).request(`/api/runs/${runId}/log`) };
    expect(res.res.status).toBe(200);
    expect(res.res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(res.res.headers.get("content-disposition")).toBe(`attachment; filename="quine-${taskId}-${runId}.log.txt"`);
    expect(res.res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.res.headers.get("cache-control")).toBe("no-store");
    expect(await res.res.text()).toContain("2026-12-09T10:00:00.000Z build message Hallo\n    zweite Zeile\n2026-12-09T10:00:01.000Z build file_change a.ts");
  });

  it("404 bei unbekanntem Lauf; leerer Verlauf gibt leeren Text", async () => {
    const { h, runId } = await withRun();
    expect((await h.api("GET", "/api/runs/gibt-es-nicht/log")).status).toBe(404);
    const res = await h.quine.history.read(runId);
    expect(formatRunLog({ phase: "build" }, res.events, res.truncated)).toBe("");
  });
});

describe("formatRunLog", () => {
  const at = "2026-12-09T10:00:00.000Z";
  it("eine Zeile je Ereignis, mehrzeilige Texte eingerückt", () => {
    const text = formatRunLog({ phase: "build" }, [
      { seq: 1, at, event: { type: "message", text: "a\nb" } },
      { seq: 2, at, event: { type: "done", ok: true, summary: "fertig" } },
    ], false);
    expect(text).toBe(`# Zeiten: UTC (ISO 8601 mit Z)\n${at} build message a\n    b\n${at} build done fertig\n`);
  });
  it("gekürzter Verlauf bekommt eine Hinweiszeile", () => {
    expect(formatRunLog({ phase: "build" }, [], true)).toContain("# Verlauf gekürzt");
  });
  it("Dateiname", () => expect(logFileName("t1", "r1")).toBe("quine-t1-r1.log.txt"));
});

describe("formatRunLog Kopf", () => {
  it("nennt UTC im Kopf, Zeilen bleiben ISO mit Z", () => {
    const at = "2026-12-10T14:04:30.000Z";
    const text = formatRunLog({ phase: "review" }, [{ seq: 1, at, event: { type: "done", ok: true, summary: "ok" } }], false);
    expect(text.split("\n")[0]).toBe("# Zeiten: UTC (ISO 8601 mit Z)");
    expect(text).toContain(`${at} review done ok`);
  });
});
