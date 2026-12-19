import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { StreamTranslator } from "../src/translate.js";
import { WORKSPACE, translate } from "./helpers.js";

const iso = (seconds: number): string => new Date(seconds * 1000).toISOString();
const doneOf = (events: AgentEvent[]) => events.filter((e) => e.type === "done");

describe("echte Aufnahmen (Claude Code 2.1.330)", () => {
  it("nicht angemeldet: genau ein done mit ok=false und der Meldung der CLI; die synthetische Nachricht erscheint nicht doppelt", () => {
    const { events, translator } = translate("real-not-logged-in");
    expect(events).toEqual([{ type: "done", ok: false, summary: "Not logged in · Please run /login" }]);
    expect(translator.version).toBe("2.1.330");
    expect(translator.model).toBe("claude-opus-5-5");
  });

  it("ungültiges Token: Wiederholungen als Meldungen, dann done ok=false mit dem 401", () => {
    const { events } = translate("real-invalid-token");
    expect(events).toEqual([
      { type: "message", text: "API-Fehler 401 (authentication_failed), neuer Versuch 1/10" },
      { type: "message", text: "API-Fehler 401 (authentication_failed), neuer Versuch 2/10" },
      { type: "done", ok: false, summary: "Failed to authenticate. API Error: 401 OAuth access token is invalid." },
    ]);
  });

  it("ein Anmeldefehler ist kein Limit", () => {
    for (const name of ["real-not-logged-in", "real-invalid-token"]) {
      expect(translate(name).events.some((e) => e.type === "usage" && e.limitHit)).toBe(false);
    }
  });
});

describe("Ereignisse aus dem Stream", () => {
  it("erfolgreicher Lauf: message, tool_call, file_change (relativer Pfad), usage, done", () => {
    const { events } = translate("success-write-file");
    expect(events).toEqual([
      { type: "message", text: "Ich lege die Datei README-test.md an." },
      { type: "tool_call", id: "toolu_01", name: "Write", input: { file_path: "/workspace/README-test.md", content: "Dies ist ein Test.\n" } },
      { type: "file_change", path: "README-test.md" },
      { type: "tool_call", id: "toolu_02", name: "Bash", input: { command: "git status --short\ncat README-test.md" } },
      { type: "message", text: "README-test.md ist angelegt." }, // „thinking“ erscheint nicht
      {
        type: "usage",
        tokens: 5696,
        costUsd: 0.0312,
        models: [{ model: "claude-sonnet-5-5", input: 580, output: 116, cacheRead: 4000, cacheWrite: 1000, costUsd: 0.0312 }],
      },
      { type: "done", ok: true, summary: "README-test.md ist angelegt." },
    ]);
  });

  it("abgelehnte Werkzeuge: approval_request im Strom, dazu die aus dem Ergebnis, ohne Doppelte; URL nur mit Host", () => {
    const { events } = translate("permission-denied");
    expect(events.filter((e) => e.type === "approval_request")).toEqual([
      { type: "approval_request", action: "WebFetch: example.org", risk: "high" }, // aus dem Strom
      { type: "approval_request", action: "Task", risk: "high" }, // nur in permission_denials
    ]);
    // Reihenfolge: Strom zuerst, Ergebnis-Liste, usage, done am Ende
    expect(events.map((e) => e.type)).toEqual([
      "message",
      "tool_call",
      "approval_request",
      "tool_call",
      "tool_call",
      "message",
      "approval_request",
      "usage",
      "done",
    ]);
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "Fertig, ohne Dokumentation." });
    // Das Token in der URL steht nirgends im Ereignis.
    expect(JSON.stringify(events.filter((e) => e.type === "approval_request"))).not.toContain("geheim-abc");
  });

  it("ein abgelehntes Werkzeug ist kein Fehler des Laufs", () => {
    const done = doneOf(translate("permission-denied").events);
    expect(done).toEqual([{ type: "done", ok: true, summary: "Fertig, ohne Dokumentation." }]);
  });

  it("Fehler eines Werkzeugs (Befehl scheitert, EACCES) ist keine Freigabe-Anfrage; file_change nur nach Erfolg", () => {
    const { events } = translate("tool-error-and-edit");
    expect(events.filter((e) => e.type === "approval_request")).toEqual([]);
    expect(events.filter((e) => e.type === "file_change")).toEqual([
      { type: "file_change", path: "src/a.ts" },
      { type: "file_change", path: "analyse.ipynb" },
      { type: "file_change", path: "/etc/passwd" }, // außerhalb des Klons bleibt absolut
    ]);
    expect(events.filter((e) => e.type === "tool_call").map((e) => (e.type === "tool_call" ? e.name : ""))).toEqual(["Bash", "Edit", "NotebookEdit", "Write", "Write"]);
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "Teilweise erledigt." });
  });

  it("error_max_turns und error_during_execution: done mit ok=false und Begründung", () => {
    const turns = translate("error-max-turns").events;
    expect(turns).toEqual([
      { type: "message", text: "Ich probiere es weiter." },
      { type: "usage", tokens: 10500 },
      { type: "done", ok: false, summary: "Maximale Rundenzahl erreicht" },
    ]);
    expect(translate("error-during-execution").events).toEqual([
      { type: "done", ok: false, summary: "Fehler bei der Ausführung: MCP-Server factory konnte nicht gestartet werden; Zeitüberschreitung" },
    ]);
  });

  it("Zeilen, die kein erwartetes JSON sind, und unbekannte Ereignisse stören nicht", () => {
    const { events } = translate("odd-lines");
    expect(events).toEqual([
      { type: "message", text: "Warnung: nicht im JSON-Format auf stdout" },
      { type: "message", text: "Hallo" },
      { type: "done", ok: true, summary: "Fertig" },
    ]);
  });

  it("jeder Stream liefert genau ein done, und es ist das letzte Ereignis", () => {
    for (const name of ["real-not-logged-in", "real-invalid-token", "success-write-file", "permission-denied", "limit-usage-reached", "limit-hit-text", "rate-limit-event", "error-max-turns", "error-during-execution", "tool-error-and-edit", "odd-lines", "subagent-result"]) {
      const { events } = translate(name);
      expect([name, doneOf(events).length]).toEqual([name, 1]);
      expect([name, events.at(-1)?.type]).toEqual([name, "done"]);
    }
  });
});

describe("Limits (usage.limitHit)", () => {
  it("„usage limit reached|<Unix-Zeit>“: limitHit mit resetsAt", () => {
    const { events } = translate("limit-usage-reached");
    expect(events).toEqual([
      { type: "message", text: "Ich fange an." },
      { type: "usage", tokens: 55 },
      { type: "usage", limitHit: true, resetsAt: iso(1796569200) },
      { type: "done", ok: false, summary: "Claude AI usage limit reached|1796569200" },
    ]);
  });

  it("Limit ohne eindeutige Zeit („resets 3pm“): limitHit ohne resetsAt, nichts geraten", () => {
    const { events } = translate("limit-hit-text");
    expect(events).toEqual([
      { type: "usage", limitHit: true },
      { type: "done", ok: false, summary: "You've hit your limit · resets 3pm (Europe/Berlin)" },
    ]);
  });

  it("rate_limit_event: nur eine Ablehnung zählt; Warnung nicht; Zeit aus resetsAt", () => {
    const { events } = translate("rate-limit-event");
    expect(events).toEqual([
      { type: "message", text: "Weiter geht es." },
      { type: "usage", tokens: 12 },
      { type: "usage", limitHit: true, resetsAt: iso(1796569200) },
      { type: "done", ok: false, summary: "5-hour limit reached" },
    ]);
  });

  it("limitHit wird nur einmal gemeldet, auch wenn mehrere Signale kommen", () => {
    const { events } = translate("limit-usage-reached");
    expect(events.filter((e) => e.type === "usage" && e.limitHit)).toHaveLength(1);
  });
});

describe("finish: genau ein done, auch ohne result", () => {
  const make = () => new StreamTranslator({ workspace: WORKSPACE, redact: (t) => t.split("GEHEIM").join("***") });

  it("Stream endet ohne Ergebnis", () => {
    expect(make().finish({ exitCode: 0, stderr: "", cancelled: false })).toEqual([{ type: "done", ok: false, summary: "Der Stream endete ohne Ergebnis" }]);
  });

  it("Exitcode ≠ 0: letzte stderr-Zeilen, geschwärzt", () => {
    const events = make().finish({ exitCode: 2, stderr: "a\nb\nc\nd GEHEIM\n", cancelled: false });
    expect(events).toEqual([{ type: "done", ok: false, summary: "claude beendete sich mit Code 2: b | c | d ***" }]);
  });

  it("Zeitlimit (124) und Abbruch", () => {
    expect(make().finish({ exitCode: 124, stderr: "", cancelled: false })).toEqual([{ type: "done", ok: false, summary: "Zeitlimit erreicht, claude wurde beendet" }]);
    expect(make().finish({ exitCode: 143, stderr: "", cancelled: true })).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
  });

  it("Abbruch hat Vorrang vor dem Exitcode", () => {
    expect(make().finish({ exitCode: 124, stderr: "x", cancelled: true })[0]).toMatchObject({ summary: "Lauf abgebrochen" });
  });

  it("nach einem result gibt finish nichts mehr aus", () => {
    const t = make();
    t.feed(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", usage: {} }));
    expect(t.finished).toBe(true);
    expect(t.finish({ exitCode: 0, stderr: "", cancelled: false })).toEqual([]);
    expect(t.finish({ exitCode: 1, stderr: "x", cancelled: true })).toEqual([]);
  });

  it("API-Fehler ohne result: die Meldung der CLI wird die Begründung", () => {
    const t = make();
    t.feed(JSON.stringify({ type: "assistant", error: "authentication_failed", message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in" }] } }));
    expect(t.finish({ exitCode: 1, stderr: "", cancelled: false })).toEqual([{ type: "done", ok: false, summary: "Not logged in" }]);
  });

  it("Limit ohne result: limitHit vor done", () => {
    const t = make();
    t.feed(JSON.stringify({ type: "assistant", error: "rate_limit", message: { model: "<synthetic>", content: [{ type: "text", text: "Zu viel" }] } }));
    expect(t.finish({ exitCode: 1, stderr: "", cancelled: false })).toEqual([
      { type: "usage", limitHit: true },
      { type: "done", ok: false, summary: "Zu viel" },
    ]);
  });
});

describe("Schwärzen, Kürzen, Sonderfälle", () => {
  const redacting = () => new StreamTranslator({ workspace: WORKSPACE, redact: (t) => t.split("sk-ant-GEHEIM").join("***") });

  it("Zugangsdaten stehen in keinem Ereignis: Nachrichten, Zusammenfassung, Fehlertext", () => {
    const t = redacting();
    const events = [
      ...t.feed("Fehler mit sk-ant-GEHEIM auf stdout"),
      ...t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Mein Token ist sk-ant-GEHEIM" }] } })),
      ...t.feed(JSON.stringify({ type: "result", is_error: true, result: "Ungültig: sk-ant-GEHEIM", usage: {} })),
    ];
    expect(JSON.stringify(events)).not.toContain("sk-ant-GEHEIM");
    expect(events).toEqual([
      { type: "message", text: "Fehler mit *** auf stdout" },
      { type: "message", text: "Mein Token ist ***" },
      { type: "done", ok: false, summary: "Ungültig: ***" },
    ]);
  });

  it("sehr lange Texte werden gekürzt (Nachricht 4000, Zusammenfassung 2000 Zeichen)", () => {
    const t = redacting();
    const [message] = t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "x".repeat(10_000) }] } }));
    expect(message?.type === "message" && message.text.length).toBe(4000);
    const done = t.feed(JSON.stringify({ type: "result", is_error: false, result: "y".repeat(10_000), usage: {} })).at(-1);
    expect(done?.type === "done" && done.summary.length).toBe(2000);
  });

  it("tool_call gibt die Eingabe unverändert weiter; bei MCP-Werkzeugen nur Server und Werkzeug (Argumente können Zugangsdaten enthalten)", () => {
    const t = redacting();
    const input = { a: [1, { b: null }], c: "ü" };
    expect(t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__factory__ask", input }] } }))).toEqual([
      { type: "tool_call", id: "t1", name: "mcp__factory__ask", input: { server: "factory", tool: "ask" } },
    ]);
  });

  it("MCP-Werkzeug abgelehnt: Risiko high", () => {
    const t = redacting();
    t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__fremd__x", input: {} }] } }));
    expect(
      t.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "Claude requested permissions to use mcp__fremd__x, but you haven't granted it yet." }], is_error: true }] } })),
    ).toEqual([{ type: "approval_request", action: "MCP fremd/x", risk: "high" }]);
  });

  it("Bearbeiten außerhalb eines Pflicht-Feldes (Write ohne file_path) erzeugt kein file_change", () => {
    const t = redacting();
    t.feed(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Write", input: {} }] } }));
    expect(t.feed(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok", is_error: false }] } }))).toEqual([]);
  });

  it("429 im Ergebnis ohne Text zum Limit gilt trotzdem als Limit", () => {
    const t = redacting();
    expect(t.feed(JSON.stringify({ type: "result", is_error: true, api_error_status: 429, result: "Overloaded", usage: {} }))).toEqual([
      { type: "usage", limitHit: true },
      { type: "done", ok: false, summary: "Overloaded" },
    ]);
  });

  it("usage: Eingabe, Ausgabe und Cache-Tokens zählen", () => {
    const t = redacting();
    expect(t.feed(JSON.stringify({ type: "result", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } }))[0]).toEqual({
      type: "usage",
      tokens: 135,
    });
  });

  it("usage: fehlende, negative und ungültige Werte zählen als 0", () => {
    const t = redacting();
    expect(t.feed(JSON.stringify({ type: "result", is_error: false, result: "ok", usage: { input_tokens: 10, output_tokens: -5, cache_read_input_tokens: "x", cache_creation_input_tokens: null } }))[0]).toEqual({
      type: "usage",
      tokens: 10,
    });
  });
});

describe("Kosten und Modelle (usage.costUsd, usage.models)", () => {
  const resultOf = (extra: Record<string, unknown>): AgentEvent[] => {
    const t = new StreamTranslator({ workspace: WORKSPACE, redact: (s: string) => s });
    return t.feed(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "ok", ...extra }));
  };
  const usageOf = (events: AgentEvent[]) => events.filter((e) => e.type === "usage");

  it("ohne Kosten und Modelle fehlen die Felder (nicht 0)", () => {
    expect(usageOf(resultOf({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 } }))).toEqual([{ type: "usage", tokens: 115 }]);
    expect(usageOf(resultOf({ usage: {} }))).toEqual([]);
  });

  it("nur Kosten oder nur Modelle ergeben trotzdem ein usage-Ereignis", () => {
    expect(usageOf(resultOf({ total_cost_usd: 0.5 }))).toEqual([{ type: "usage", costUsd: 0.5 }]);
    expect(usageOf(resultOf({ modelUsage: { m: { costUSD: 0 } } }))).toEqual([{ type: "usage", models: [{ model: "m", costUsd: 0 }] }]);
  });

  it("negative, nicht endliche und Textwerte entfallen", () => {
    const events = usageOf(
      resultOf({
        total_cost_usd: -1,
        modelUsage: { a: { inputTokens: -5, outputTokens: "7", cacheReadInputTokens: null, cacheCreationInputTokens: 3, costUSD: Number.NaN }, b: "x" },
      }),
    );
    expect(events).toEqual([{ type: "usage", tokens: 3, models: [{ model: "a", cacheWrite: 3 }] }]);
    expect(usageOf(resultOf({ total_cost_usd: "0.3" }))).toEqual([]);
  });

  it("höchstens 20 Modelle; Namen über 100 Zeichen entfallen", () => {
    const modelUsage: Record<string, unknown> = { ["x".repeat(101)]: { inputTokens: 1 } };
    for (let i = 0; i < 30; i++) modelUsage[`model-${i}`] = { inputTokens: i };
    const e = usageOf(resultOf({ modelUsage }))[0];
    const models = e?.type === "usage" ? (e.models ?? []) : [];
    expect(models).toHaveLength(20);
    expect(models.some((m) => m.model.length > 100)).toBe(false);
    expect(models[0]?.model).toBe("model-0");
  });
});

describe("Subagents: Tokens und Kosten (Entscheidung 0049, Baustein C; Fixture nachgebaut)", () => {
  const result = (extra: Record<string, unknown>): AgentEvent[] =>
    new StreamTranslator({ workspace: WORKSPACE, redact: (s: string) => s }).feed(JSON.stringify({ type: "result", is_error: false, result: "ok", ...extra }));

  it("nachgebauter Strom: usage trägt alle Modelle, Tokens aus modelUsage inkl. Cache, Kosten aus total_cost_usd", () => {
    const { events } = translate("subagent-result");
    const usage = events.filter((e) => e.type === "usage");
    expect(usage).toEqual([
      {
        type: "usage",
        tokens: 520,
        costUsd: 0.0123,
        models: [
          { model: "claude-opus-5-5", input: 100, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 },
          { model: "claude-haiku-5-5", input: 300, output: 40, cacheRead: 50, cacheWrite: 10, costUsd: 0.0023 },
        ],
      },
    ]);
    expect(events.filter((e) => e.type === "message" && e.text.startsWith("Subagents:"))).toHaveLength(1);
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
  });

  it("Subagent-Modelle gehen nicht verloren, wenn usage kleiner ist; kein Doppelzählen", () => {
    const only = result({ usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: { a: { inputTokens: 100, outputTokens: 20 }, b: { inputTokens: 300 } } });
    expect(only[0]).toMatchObject({ type: "usage", tokens: 420 });
    // Hauptlauf steht in beiden Feldern: gleiche Summe, nicht addiert
    const same = result({ usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: { a: { inputTokens: 100, outputTokens: 20 } } });
    expect(same[0]).toMatchObject({ type: "usage", tokens: 120 });
    // usage größer als modelUsage bleibt maßgeblich
    const bigger = result({ usage: { input_tokens: 500 }, modelUsage: { a: { inputTokens: 100 } } });
    expect(bigger[0]).toMatchObject({ type: "usage", tokens: 500 });
  });

  it("ohne Subagent-Aufruf kein Hinweis; tolerant bei negativen oder fehlenden Werten", () => {
    const events = result({ usage: {}, modelUsage: { a: { inputTokens: -5, outputTokens: "x" } } });
    expect(events.some((e) => e.type === "message")).toBe(false);
    expect(events[0]).toEqual({ type: "usage", models: [{ model: "a" }] });
  });
});

describe("Live-Log der Subagents: id und parentId (Entscheidung 0049, Baustein F)", () => {
  const assistantLine = (blocks: unknown[], parent?: unknown): string =>
    JSON.stringify({ type: "assistant", ...(parent === undefined ? {} : { parent_tool_use_id: parent }), message: { content: blocks } });
  const use = (id: string | undefined, name: string, input: unknown = {}) => ({ type: "tool_use", ...(id === undefined ? {} : { id }), name, input });

  it("Agent-Aufruf mit id, Kind-Aufrufe mit parentId; oberste Ebene ohne parentId", () => {
    const t = new StreamTranslator({ workspace: WORKSPACE, redact: (s) => s });
    const top = t.feed(assistantLine([use("A1", "Agent", { description: "x" })], null));
    const child = t.feed(assistantLine([use("B1", "Bash", { command: "ls" })], "A1"));
    expect(top).toEqual([{ type: "tool_call", id: "A1", name: "Agent", input: { description: "x" } }]);
    expect(child).toEqual([{ type: "tool_call", id: "B1", parentId: "A1", name: "Bash", input: { command: "ls" } }]);
    expect(top[0]).not.toHaveProperty("parentId");
  });

  it("Alias Task wird gleich behandelt", () => {
    const t = new StreamTranslator({ workspace: WORKSPACE, redact: (s) => s });
    expect(t.feed(assistantLine([use("T1", "Task")]))).toEqual([{ type: "tool_call", id: "T1", name: "Task", input: {} }]);
    expect(t.feed(assistantLine([use("T2", "Read")], "T1"))[0]).toMatchObject({ id: "T2", parentId: "T1" });
  });

  it("MCP-Aufruf im Subagent behält id/parentId, aber ohne Argumente", () => {
    const t = new StreamTranslator({ workspace: WORKSPACE, redact: (s) => s });
    expect(t.feed(assistantLine([use("M1", "mcp__factory__ask", { secret: "x" })], "A1"))).toEqual([
      { type: "tool_call", id: "M1", parentId: "A1", name: "mcp__factory__ask", input: { server: "factory", tool: "ask" } },
    ]);
  });

  it("Aufruf ohne id bleibt wie bisher", () => {
    const t = new StreamTranslator({ workspace: WORKSPACE, redact: (s) => s });
    expect(t.feed(assistantLine([use(undefined, "Bash", { command: "ls" })]))).toEqual([{ type: "tool_call", name: "Bash", input: { command: "ls" } }]);
  });

  it("nicht-String parent_tool_use_id wird ignoriert; lange Kennungen werden begrenzt", () => {
    const t = new StreamTranslator({ workspace: WORKSPACE, redact: (s) => s });
    for (const bad of [42, { a: 1 }, true, ""]) {
      expect(t.feed(assistantLine([use("X", "Bash")], bad))[0]).not.toHaveProperty("parentId");
    }
    const long = "k".repeat(500);
    const ev = t.feed(assistantLine([use(long, "Bash")], long))[0] as unknown as { id: string; parentId: string };
    expect(ev.id.length).toBeLessThanOrEqual(200);
    expect(ev.parentId.length).toBeLessThanOrEqual(200);
  });
});
