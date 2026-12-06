import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { normalizePath, summarizeFileChanges } from "@/lib/file-changes";

const entries = (events: AgentEvent[]) => events.map((event, i) => ({ at: `2026-12-06T10:00:0${i}.000Z`, seq: i + 1, event }));
const change = (path: string): AgentEvent => ({ type: "file_change", path });

describe("summarizeFileChanges", () => {
  it("jede Datei einmal, in der Reihenfolge des ersten Auftretens; mitgezählt, wie oft sie gemeldet wurde (Agent und Worker)", () => {
    const result = summarizeFileChanges(entries([change("src/a.ts"), change("b.ts"), { type: "message", text: "x" }, change("src/a.ts"), change("neu datei.txt"), change("b.ts"), change("src/a.ts")]));
    expect(result).toEqual([
      { path: "src/a.ts", reports: 3 },
      { path: "b.ts", reports: 2 },
      { path: "neu datei.txt", reports: 1 },
    ]);
  });

  it("gleicht Schreibweisen an: ./, /workspace/, Windows-Trenner, Leerraum", () => {
    expect(summarizeFileChanges(entries([change("src/a.ts"), change("./src/a.ts"), change("/workspace/src/a.ts"), change("src\\a.ts"), change("  src/a.ts ")]))).toEqual([{ path: "src/a.ts", reports: 5 }]);
    expect(normalizePath("././x/y")).toBe("x/y");
  });

  it("Dateien unter .quine/ gehören dem Worker und erscheinen nicht; leere Pfade auch nicht", () => {
    expect(summarizeFileChanges(entries([change(".quine/plan.json"), change(".quine"), change("/workspace/.quine/notiz.txt"), change(""), change("src/x.ts")]))).toEqual([{ path: "src/x.ts", reports: 1 }]);
  });

  it("andere Ereignisse und ein leerer Verlauf ergeben nichts", () => {
    expect(summarizeFileChanges([])).toEqual([]);
    expect(summarizeFileChanges(entries([{ type: "message", text: "a" }, { type: "done", ok: true, summary: "x" }]))).toEqual([]);
  });

  it("ein Verzeichnis ähnlichen Namens (.quine-extra) wird nicht verschluckt", () => {
    expect(summarizeFileChanges(entries([change(".quine-extra/x"), change(".quinefile")])).map((f) => f.path)).toEqual([".quine-extra/x", ".quinefile"]);
  });
});
