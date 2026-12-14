import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { StreamTranslator, relativeInside } from "../src/translate.js";
import { translate } from "./helpers.js";

const dones = (events: AgentEvent[]): AgentEvent[] => events.filter((e) => e.type === "done");

describe("StreamTranslator", () => {
  it("echte Aufnahme ohne Netz: Wiederverbindungen als Nachrichten, genau ein done ok=false", () => {
    const { events } = translate("real-no-network", { exitCode: 124, stderr: "", cancelled: false });
    expect(events.filter((e) => e.type === "message").length).toBeGreaterThanOrEqual(4);
    expect(dones(events)).toEqual([{ type: "done", ok: false, summary: "Zeitlimit erreicht, codex wurde beendet" }]);
    expect(events.at(-1)?.type).toBe("done");
  });

  it("Erfolg: Befehl, Dateiänderungen (nur innerhalb), MCP ohne Argumente, usage, done", () => {
    const { events, translator } = translate("success-command-file");
    expect(translator.threadId).toBe("01a26bc1-0000-7000-8000-000000000001");
    expect(events.filter((e) => e.type === "tool_call")).toEqual([
      { type: "tool_call", name: "shell", input: { command: "bash -lc 'ls'" } },
      { type: "tool_call", name: "mcp__quine__ask", input: { server: "quine", tool: "ask" } },
    ]);
    expect(events.filter((e) => e.type === "file_change")).toEqual([
      { type: "file_change", path: "README-test.md" },
      { type: "file_change", path: "src/a.ts" },
    ]);
    expect(JSON.stringify(events)).not.toContain("geheim-geheim");
    expect(events.find((e) => e.type === "usage")).toEqual({ type: "usage", tokens: 1280 });
    expect(dones(events)).toEqual([{ type: "done", ok: true, summary: "README-test.md ist angelegt." }]);
  });

  it("usage nennt das Modell mit Cache-Anteil, wenn es bekannt ist; costUsd fehlt", () => {
    const t = new StreamTranslator({ workspace: "/workspace", redact: (x) => x, model: "gpt-x" });
    const out = t.feed('{"type":"turn.completed","usage":{"input_tokens":100,"cached_input_tokens":60,"output_tokens":10}}');
    expect(out[0]).toEqual({ type: "usage", tokens: 110, models: [{ model: "gpt-x", input: 40, output: 10, cacheRead: 60 }] });
  });

  it("turn.failed: done ok=false mit Meldung", () => {
    const { events } = translate("turn-failed");
    expect(dones(events)).toEqual([{ type: "done", ok: false, summary: "unexpected status 401 Unauthorized: Token expired" }]);
  });

  it("Abo-Limit: usage limitHit vor done", () => {
    const { events } = translate("limit-hit");
    const i = events.findIndex((e) => e.type === "usage");
    expect(events[i]).toEqual({ type: "usage", limitHit: true });
    expect(events.at(-1)?.type).toBe("done");
    expect(dones(events)).toHaveLength(1);
  });

  it("kaputte und unbekannte Zeilen: kein Absturz, JWT geschwärzt nur über redact, genau ein done", () => {
    const t = new StreamTranslator({ workspace: "/workspace", redact: (x) => x.replace(/eyJ\S+/g, "***") });
    const events: AgentEvent[] = [];
    for (const l of ["{\"type\":\"thread.started\"}", "Fehler eyJhbGciOiJIUzI1NiJ9.x.y", "[1,2]", "{\"type\":\"zukunft.neu\"}", "{\"type\":\"item.completed\",\"item\":{\"type\":\"neue_art\"}}", "{kaputt", "{\"type\":\"item.completed\",\"item\":{\"id\":\"a\",\"type\":\"agent_message\",\"text\":\"ok\"}}"]) events.push(...t.feed(l));
    events.push(...t.finish({ exitCode: 0, stderr: "", cancelled: false }));
    expect(events.filter((e) => e.type === "message").map((e) => (e as { text: string }).text)).toEqual(["Fehler ***", "{kaputt", "ok"]);
    expect(dones(events)).toHaveLength(1);
  });

  it("finish: Abbruch, Exitcode, ohne Ergebnis; nach turn.completed nur ein done", () => {
    const t = (): StreamTranslator => new StreamTranslator({ workspace: "/w", redact: (x) => x });
    expect(t().finish({ exitCode: 143, stderr: "", cancelled: true })).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
    expect(t().finish({ exitCode: 2, stderr: "a\nb", cancelled: false })[0]).toMatchObject({ ok: false, summary: "codex beendete sich mit Code 2: a | b" });
    expect(t().finish({ exitCode: 0, stderr: "", cancelled: false })[0]).toMatchObject({ summary: "Der Stream endete ohne Ergebnis" });
    const done = new StreamTranslator({ workspace: "/w", redact: (x) => x });
    done.feed('{"type":"turn.completed","usage":{}}');
    expect(done.finish({ exitCode: 0, stderr: "", cancelled: false })).toEqual([]);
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
