import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { buildSession, filterSteps, firstError, flattenSteps, formatDuration, matchesQuery, parseMcpName, searchSteps } from "../src/lib/agent-session";
import type { LogLine } from "../src/lib/merge-history";

const line = (event: AgentEvent | Record<string, unknown>, sec: number, seq?: number, runId = "r1"): LogLine => ({
  runId,
  at: new Date(Date.UTC(2026, 11, 10, 12, 0, sec)).toISOString(),
  seq,
  event: event as AgentEvent,
});
const tool = (name: string, input: unknown, extra: Record<string, unknown> = {}) => ({ type: "tool_call", name, input, ...extra });

describe("buildSession", () => {
  it("erkennt Befehl, Lesen, Änderung, Skill, MCP und Subagent", () => {
    const steps = buildSession([
      line({ type: "message", text: "Los" }, 0, 1),
      line(tool("Bash", { command: "pnpm test" }), 2, 2),
      line(tool("Read", { file_path: "/workspace/src/a.ts" }), 3, 3),
      line(tool("Edit", { file_path: "/workspace/src/a.ts", old_string: "a\nb", new_string: "c" }), 4, 4),
      line(tool("Skill", { skill: "quine-skills:review" }), 5, 5),
      line(tool("mcp__quine__ask_human", { q: 1 }), 6, 6),
      line(tool("Task", { description: "Suche" }), 7, 7),
      line({ type: "file_change", path: "src/a.ts" }, 8, 8),
    ]);
    expect(steps.map((s) => s.kind)).toEqual(["message", "command", "read", "edit", "skill", "mcp", "subagent", "file"]);
    expect(steps[1]?.command).toBe("pnpm test");
    expect(steps[2]?.path).toBe("src/a.ts");
    expect(steps[3]?.diff).toEqual([
      { sign: "-", text: "a" },
      { sign: "-", text: "b" },
      { sign: "+", text: "c" },
    ]);
    expect(steps[4]?.skill).toBe("quine-skills:review");
    expect(steps[5]?.mcp).toEqual({ server: "quine", tool: "ask_human" });
  });

  it("Write zeigt den Inhalt als Hinzugefügtes, lange Diffs werden gekürzt", () => {
    const [w] = buildSession([line(tool("Write", { file_path: "x.ts", content: Array.from({ length: 300 }, (_, i) => `l${i}`).join("\n") }), 0, 1)]);
    expect(w?.diff).toHaveLength(200);
    expect(w?.diffTruncated).toBe(true);
    expect(w?.diff?.every((d) => d.sign === "+")).toBe(true);
  });

  it("Dauer aus Zeitstempeln bis zum nächsten Ereignis desselben Laufs; letzter Schritt ohne Dauer", () => {
    const steps = buildSession([line({ type: "message", text: "a" }, 0, 1), line({ type: "message", text: "x" }, 1, 1, "r2"), line({ type: "message", text: "b" }, 5, 2)]);
    expect(steps.map((s) => s.durationMs)).toEqual([5000, undefined, undefined]);
  });

  it("zeigt Ausgabe und Exit-Code nur, wenn das Ereignis sie trägt", () => {
    const [plain, rich] = buildSession([line(tool("Bash", { command: "ls" }), 0, 1), line(tool("Bash", { command: "false" }, { output: "x", exitCode: 1, durationMs: 40 }), 1, 2)]);
    expect(plain?.exitCode).toBeUndefined();
    expect(plain?.output).toBeUndefined();
    expect(plain?.error).toBe(false);
    expect(rich).toMatchObject({ output: "x", exitCode: 1, error: true, durationMs: 40 });
  });

  it("rückt Kinder nur mit parentId ein, sonst bleibt alles flach", () => {
    const flat = buildSession([line(tool("Task", { description: "t" }, { id: "T" }), 0, 1), line(tool("Bash", { command: "ls" }), 1, 2)]);
    expect(flat.map((s) => s.depth)).toEqual([0, 0]);
    const nested = buildSession([line(tool("Task", { description: "t" }, { id: "T" }), 0, 1), line(tool("Bash", { command: "ls" }, { parentId: "T" }), 1, 2), line({ type: "message", text: "ende" }, 2, 3)]);
    expect(nested).toHaveLength(2);
    expect(nested[0]?.children[0]).toMatchObject({ kind: "command", depth: 1 });
    expect(flattenSteps(nested).map((s) => s.kind)).toEqual(["subagent", "command", "message"]);
  });

  it("mehrere Subagents parallel (Werkzeug Agent): Kinder je parentId, Hinweise des Plugins bleiben als Nachricht auf oberster Ebene", () => {
    const nested = buildSession([
      line({ type: "message", text: "Subagents: bis zu 2" }, 0, 1),
      line(tool("Agent", { description: "a" }, { id: "A1" }), 1, 2),
      line(tool("Agent", { description: "b" }, { id: "A2" }), 1, 3),
      line(tool("Read", { file_path: "/workspace/x.ts" }, { id: "R1", parentId: "A2" }), 2, 4),
      line(tool("Bash", { command: "ls" }, { id: "B1", parentId: "A1" }), 2, 5),
      line({ type: "message", text: "Subagents: abgelehnt: Tiefe" }, 3, 6),
    ]);
    expect(nested.map((s) => s.kind)).toEqual(["message", "subagent", "subagent", "message"]);
    expect(nested[1]?.children.map((c) => c.kind)).toEqual(["command"]);
    expect(nested[2]?.children.map((c) => [c.kind, c.depth])).toEqual([["read", 1]]);
    expect(nested[0]?.depth).toBe(0);
    expect(nested[3]?.summary).toBe("Subagents: abgelehnt: Tiefe");
    expect(flattenSteps(filterSteps(nested, "commands")).map((s) => s.kind)).toEqual(["subagent", "command"]);
  });

  it("unbekannte parentId bleibt oberste Ebene; Schlüssel auch ohne seq stabil", () => {
    const a = buildSession([line(tool("Bash", { command: "ls" }, { parentId: "?" }), 0), line({ type: "message", text: "m" }, 1)]);
    expect(a.map((s) => s.depth)).toEqual([0, 0]);
    expect(a.map((s) => s.key)).toEqual(["r1@1", "r1@2"]);
    expect(buildSession([line({ type: "message", text: "m" }, 1, 7)])[0]?.key).toBe("r1#7");
  });
});

describe("Fehler", () => {
  it("erster Fehler: done ok=false, Freigabe, Limit, rote Prüfung", () => {
    const k = (events: AgentEvent[]) => firstError(buildSession(events.map((e, i) => line(e, i, i + 1))))?.kind;
    expect(k([{ type: "message", text: "ok" }, { type: "done", ok: false, summary: "x" }])).toBe("done");
    expect(k([{ type: "message", text: "ok" }, { type: "approval_request", action: "rm", risk: "high" }])).toBe("approval");
    expect(k([{ type: "usage", limitHit: true }])).toBe("usage");
    expect(k([{ type: "message", text: "Prüfung vor dem Push: rot, Runde 1 von 2" }])).toBe("message");
    expect(k([{ type: "message", text: "Prüfung vor dem Push: grün" }, { type: "done", ok: true, summary: "" }])).toBeUndefined();
  });
});

describe("Suche und Filter", () => {
  const steps = buildSession([
    line({ type: "message", text: "Starte" }, 0, 1),
    line(tool("Task", { description: "Sub" }, { id: "T" }), 1, 2),
    line(tool("Bash", { command: "pnpm TEST" }, { parentId: "T" }), 2, 3),
    line(tool("Edit", { file_path: "a.ts", old_string: "x", new_string: "test()" }, { parentId: "T" }), 3, 4),
    line({ type: "file_change", path: "a.ts" }, 4, 5),
  ]);
  it("Volltextsuche ohne Groß-/Kleinschreibung mit Trefferzähler, auch im Diff", () => {
    const r = searchSteps(steps, "test");
    expect(r.count).toBe(2);
    expect(r.keys).toEqual(["r1#3", "r1#4"]);
    expect(searchSteps(steps, "  ").count).toBe(0);
    expect(matchesQuery(flattenSteps(steps)[0]!, "starte")).toBe(true);
  });
  it("nur Befehle behält den Subagent-Eltern", () => {
    const f = filterSteps(steps, "commands");
    expect(flattenSteps(f).map((s) => s.kind)).toEqual(["subagent", "command"]);
    expect(f[0]?.children).toHaveLength(1);
  });
  it("nur Änderungen: Edit und file_change", () => {
    expect(flattenSteps(filterSteps(steps, "changes")).map((s) => s.kind)).toEqual(["subagent", "edit", "file"]);
  });
  it("Filter verändert den Baum nicht", () => {
    filterSteps(steps, "commands");
    expect(steps[1]?.children).toHaveLength(2);
  });
});

describe("Hilfen", () => {
  it("MCP-Name", () => {
    expect(parseMcpName("mcp__my_srv__do__it")).toEqual({ server: "my_srv", tool: "do__it" });
    expect(parseMcpName("Bash")).toBeUndefined();
  });
  it("Dauer", () => {
    expect(formatDuration(400)).toBe("<1 s");
    expect(formatDuration(1200)).toBe("1,2 s");
    expect(formatDuration(184_000)).toBe("3 min 4 s");
    expect(formatDuration(undefined)).toBe("");
  });
});
