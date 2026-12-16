import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { StreamTranslator, relativeInside } from "../src/translate.js";
import { fixtureLines, translate } from "./helpers.js";

const dones = (events: AgentEvent[]): AgentEvent[] => events.filter((e) => e.type === "done");
const texts = (events: AgentEvent[]): string[] => events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text);

describe("StreamTranslator", () => {
  it("Erfolg: Teilstücke zu einer Nachricht, Befehl, Dateiänderungen (nur innerhalb, nur erfolgreich), usage, done", () => {
    const { events, translator } = translate("success");
    expect(translator.sessionId).toBe("01a26bc1-0000-7000-8000-0000000000aa");
    expect(texts(events)).toEqual(["Ich schaue zuerst in das Verzeichnis.", "README-test.md ist angelegt."]);
    expect(events.filter((e) => e.type === "tool_call").map((e) => (e as { name: string }).name)).toEqual(["run_shell_command", "write_file", "replace", "write_file", "write_file"]);
    expect(events[events.findIndex((e) => e.type === "tool_call")]).toEqual({ type: "tool_call", name: "run_shell_command", input: { command: "ls" } });
    expect(events.filter((e) => e.type === "file_change")).toEqual([
      { type: "file_change", path: "README-test.md" },
      { type: "file_change", path: "src/a.ts" },
    ]);
    expect(JSON.stringify(events)).not.toContain("geheim-geheim");
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", tokens: 1280, models: [{ model: "gemini-2.5-pro", input: 600, output: 280, cacheRead: 400 }] });
    expect(JSON.stringify(events)).not.toContain("costUsd");
    expect(dones(events)).toEqual([{ type: "done", ok: true, summary: "README-test.md ist angelegt." }]);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("result mit Fehler: done ok=false mit Meldung", () => {
    const { events } = translate("result-error");
    expect(dones(events)).toEqual([{ type: "done", ok: false, summary: "Please set an Auth method" }]);
  });

  it("Kontingent erschöpft: usage limitHit vor done", () => {
    const { events } = translate("limit-hit");
    const i = events.findIndex((e) => e.type === "usage");
    expect(events[i]).toEqual({ type: "usage", limitHit: true });
    expect(events.at(-1)?.type).toBe("done");
    expect(dones(events)).toHaveLength(1);
  });

  it("kaputte und unbekannte Zeilen: kein Absturz, nur geschwärzter Text, genau ein done", () => {
    const t = new StreamTranslator({ workspace: "/workspace", redact: (x) => x.replace(/eyJ\S+/g, "***") });
    const events: AgentEvent[] = [];
    for (const l of fixtureLines("odd-lines")) events.push(...t.feed(l));
    events.push(...t.finish({ exitCode: 0, stderr: "", cancelled: false }));
    expect(texts(events)).toEqual(["Fehler ***", "{kaputt", "ok"]);
    expect(events.filter((e) => e.type === "file_change")).toEqual([]);
    expect(dones(events)).toHaveLength(1);
  });

  it("finish: Abbruch, Zeitlimit, Exitcode, ohne Ergebnis, Limit auf stderr; nach result nur ein done", () => {
    const t = (): StreamTranslator => new StreamTranslator({ workspace: "/w", redact: (x) => x });
    expect(t().finish({ exitCode: 143, stderr: "", cancelled: true })).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
    expect(t().finish({ exitCode: 124, stderr: "", cancelled: false })).toEqual([{ type: "done", ok: false, summary: "Zeitlimit erreicht, gemini wurde beendet" }]);
    expect(t().finish({ exitCode: 2, stderr: "a\nb", cancelled: false })[0]).toMatchObject({ ok: false, summary: "gemini beendete sich mit Code 2: a | b" });
    expect(t().finish({ exitCode: 0, stderr: "", cancelled: false })[0]).toMatchObject({ summary: "Der Stream endete ohne Ergebnis" });
    expect(t().finish({ exitCode: 1, stderr: "429 RESOURCE_EXHAUSTED", cancelled: false })[0]).toEqual({ type: "usage", limitHit: true });
    const done = t();
    done.feed('{"type":"result","status":"success"}');
    expect(done.finish({ exitCode: 0, stderr: "", cancelled: false })).toEqual([]);
  });

  it("offene Teilstücke werden beim Ende ausgegeben", () => {
    const t = new StreamTranslator({ workspace: "/w", redact: (x) => x });
    t.feed('{"type":"message","role":"assistant","content":"halb","delta":true}');
    const events = t.finish({ exitCode: 1, stderr: "", cancelled: false });
    expect(events[0]).toEqual({ type: "message", text: "halb" });
    expect(dones(events)).toHaveLength(1);
  });
});

describe("relativeInside", () => {
  it("nur Pfade im Klon", () => {
    expect(relativeInside("/workspace/a/b.ts", "/workspace")).toBe("a/b.ts");
    expect(relativeInside("./a.ts", "/workspace")).toBe("a.ts");
    expect(relativeInside("/workspace", "/workspace")).toBeUndefined();
    expect(relativeInside("/tmp/x", "/workspace")).toBeUndefined();
    expect(relativeInside("a/../../b", "/workspace")).toBeUndefined();
  });
});
