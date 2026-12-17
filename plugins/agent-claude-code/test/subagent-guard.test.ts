import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GUARD_SCRIPT, SubagentStreamMonitor, guardHookSettings, prepareSubagentGuard, readGuardViolations } from "../src/subagent-guard.js";
import { FakeWorkspace } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quine-guard-test-"));
  writeFileSync(join(dir, "guard.js"), GUARD_SCRIPT);
  writeFileSync(join(dir, "counter.json"), '{"active":0}');
  writeFileSync(join(dir, "violations.log"), "");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Führt das Hook-Skript mit einem Ereignis auf stdin aus und liefert die Entscheidung (`undefined` = keine Ausgabe, also erlaubt) */
function hook(input: unknown, max = 2): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(dir, "guard.js"), dir, String(max)], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (c: Buffer) => (out += c.toString()));
    child.on("error", reject);
    child.on("close", () => resolve(out === "" ? undefined : (JSON.parse(out) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision));
    child.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
  });
}
const pre = (over: Record<string, unknown> = {}) => ({ hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: {}, ...over });
const post = (over: Record<string, unknown> = {}) => ({ hook_event_name: "PostToolUse", tool_name: "Agent", ...over });
const active = () => (JSON.parse(readFileSync(join(dir, "counter.json"), "utf8")) as { active: number }).active;
const violations = () => readFileSync(join(dir, "violations.log"), "utf8").split("\n").filter(Boolean);

describe("Hook-Skript: Zähler", () => {
  it("die ersten max Aufrufe sind erlaubt, der nächste wird abgelehnt und steht in der Verstoßdatei", async () => {
    expect(await hook(pre())).toBeUndefined();
    expect(await hook(pre())).toBeUndefined();
    expect(await hook(pre())).toBe("deny");
    expect(active()).toBe(2);
    expect(violations()).toHaveLength(1);
    expect(violations()[0]).toMatch(/limit of 2/);
  });

  it("nach dem Ende eines Aufrufs (PostToolUse, auch bei Fehler) ist wieder Platz", async () => {
    await hook(pre());
    await hook(pre());
    expect(await hook(post())).toBeUndefined();
    expect(active()).toBe(1);
    expect(await hook(pre())).toBeUndefined();
    await hook(post({ hook_event_name: "PostToolUseFailure" }));
    await hook(post());
    await hook(post());
    expect(active()).toBe(0);
  });

  it("Task und Agent werden gleich gezählt", async () => {
    expect(await hook(pre({ tool_name: "Task" }))).toBeUndefined();
    expect(await hook(pre({ tool_name: "Agent" }))).toBeUndefined();
    expect(await hook(pre({ tool_name: "Task" }))).toBe("deny");
  });

  it("andere Werkzeuge bleiben unberührt (auch bei vollem Zähler)", async () => {
    await hook(pre());
    await hook(pre());
    expect(await hook(pre({ tool_name: "Bash" }))).toBeUndefined();
    expect(active()).toBe(2);
  });

  it("ein Aufruf mit agent_id (aus einem Subagent, Tiefe 2) wird abgelehnt und zählt nicht", async () => {
    expect(await hook(pre({ agent_id: "a1", agent_type: "general-purpose" }))).toBe("deny");
    expect(active()).toBe(0);
    expect(violations()[0]).toMatch(/nesting/);
    await hook(pre());
    expect(await hook(post({ agent_id: "a1" }))).toBeUndefined();
    expect(active()).toBe(1);
  });

  it("fail closed: kaputtes JSON, kaputter Zähler, ungültige Grenze", async () => {
    expect(await hook("{kaputt")).toBe("deny");
    expect(await hook("null")).toBe("deny");
    writeFileSync(join(dir, "counter.json"), "kein json");
    expect(await hook(pre())).toBe("deny");
    writeFileSync(join(dir, "counter.json"), '{"active":-1}');
    expect(await hook(pre())).toBe("deny");
    writeFileSync(join(dir, "counter.json"), '{"active":0}');
    expect(await hook(pre(), Number.NaN)).toBe("deny");
    expect(violations().length).toBe(5);
  });

  it("parallele Aufrufe verlieren nichts (Sperre): genau max erlaubt", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => hook(pre(), 3)));
    expect(results.filter((r) => r === undefined)).toHaveLength(3);
    expect(results.filter((r) => r === "deny")).toHaveLength(5);
    expect(active()).toBe(3);
  });
});

describe("prepareSubagentGuard", () => {
  it("schreibt Skript und Zähler über stdin und liefert die Hook-Einstellung", async () => {
    const ws = new FakeWorkspace();
    const guard = await prepareSubagentGuard(ws, "/tmp/quine-claude-aB3dEf", 3);
    const writer = ws.spawns[0]!;
    expect(writer.opts.stdin).toBe(GUARD_SCRIPT);
    expect(writer.cmd.join(" ")).toContain("umask 077");
    expect(guard.violationsPath).toBe("/tmp/quine-claude-aB3dEf/subagent-guard/violations.log");
    const hooks = guard.settings.hooks as Record<string, Array<{ matcher: string; hooks: Array<{ command: string }> }>>;
    expect(hooks.PreToolUse![0]!.matcher).toBe("Agent|Task");
    expect(hooks.PreToolUse![0]!.hooks[0]!.command).toBe("node /tmp/quine-claude-aB3dEf/subagent-guard/guard.js /tmp/quine-claude-aB3dEf/subagent-guard 3");
    expect(Object.keys(hooks)).toEqual(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
    expect(guardHookSettings("/x", 2)).toBeDefined();
  });

  it("ungültige Grenze, Verzeichnis oder Schreibfehler werfen", async () => {
    const ws = new FakeWorkspace();
    await expect(prepareSubagentGuard(ws, "/tmp/x", 0)).rejects.toThrow(/ungültig/);
    await expect(prepareSubagentGuard(ws, "/tmp/x y", 2)).rejects.toThrow(/ungültig/);
    const failing = new FakeWorkspace();
    failing.spawnHandler = () => undefined;
    const origSpawn = failing.spawn.bind(failing);
    failing.spawn = (cmd, opts) => {
      const p = origSpawn(cmd, opts) as ReturnType<FakeWorkspace["spawn"]> & { stderrAdd: (t: string) => unknown; end: (c: number) => unknown };
      p.stderrAdd("kein Platz");
      p.end(1);
      return p;
    };
    await expect(prepareSubagentGuard(failing, "/tmp/x", 2)).rejects.toThrow(/kein Platz/);
  });

  it("readGuardViolations liest die Datei, bei Fehler leer", async () => {
    const ws = new FakeWorkspace();
    ws.execHandler = () => ({ code: 0, stdout: "a\n\nb\n", stderr: "" });
    expect(await readGuardViolations(ws, { dir: "/d", violationsPath: "/d/v", settings: { hooks: {} } })).toEqual(["a", "b"]);
    ws.execHandler = () => ({ code: 1, stdout: "x", stderr: "" });
    expect(await readGuardViolations(ws, { dir: "/d", violationsPath: "/d/v", settings: { hooks: {} } })).toEqual([]);
  });
});

describe("SubagentStreamMonitor", () => {
  const use = (id: string, name = "Agent", parent: string | null = null) => JSON.stringify({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input: {} }] } });
  const result = (id: string) => JSON.stringify({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });

  it("kein Verstoß bei max gleichzeitigen Aufrufen, auch wiederholt nach tool_result", () => {
    const m = new SubagentStreamMonitor(2);
    expect(m.feed(use("a"))).toBeUndefined();
    expect(m.feed(use("b", "Task"))).toBeUndefined();
    expect(m.feed(result("a"))).toBeUndefined();
    expect(m.feed(use("c"))).toBeUndefined();
  });

  const denied = (id: string) => JSON.stringify({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "denied" }] } });

  it("vom Hook abgelehnter (max+1). Aufruf ist kein Verstoß", () => {
    const m = new SubagentStreamMonitor(2);
    m.feed(use("a"));
    m.feed(use("b"));
    expect(m.feed(use("c"))).toBeUndefined();
    expect(m.feed(denied("c"))).toBeUndefined();
    expect(m.feed(result("a"))).toBeUndefined();
    expect(m.feed(use("d"))).toBeUndefined();
  });

  it("vom Hook abgelehnter verschachtelter Aufruf ist kein Verstoß", () => {
    const m = new SubagentStreamMonitor(3);
    m.feed(use("a"));
    expect(m.feed(use("n", "Agent", "a"))).toBeUndefined();
    expect(m.feed(denied("n"))).toBeUndefined();
  });

  it("Verstoß, wenn der (max+1). Aufruf nicht abgelehnt wird (Ergebnis ohne Fehler)", () => {
    const m = new SubagentStreamMonitor(2);
    m.feed(use("a"));
    m.feed(use("b"));
    m.feed(use("c"));
    expect(m.feed(result("c"))).toMatch(/nicht abgelehnt/);
  });

  it("Verstoß, wenn der überzählige Subagent arbeitet (parent_tool_use_id auf ihn)", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a"));
    m.feed(use("c"));
    expect(m.feed(use("x", "Bash", "c"))).toMatch(/Hook umgangen/);
  });

  it("Verstoß bei nicht abgelehnter Verschachtelung", () => {
    const m = new SubagentStreamMonitor(3);
    m.feed(use("a"));
    m.feed(use("n", "Agent", "a"));
    expect(m.feed(result("n"))).toMatch(/nicht abgelehnt/);
  });

  it("andere Werkzeuge, kaputte Zeilen und fremde Ereignisse sind unauffällig", () => {
    const m = new SubagentStreamMonitor(1);
    for (const l of [use("x", "Bash"), use("y", "Bash", "a"), "kein json", "null", '{"type":"system"}', result("zzz")]) expect(m.feed(l)).toBeUndefined();
  });
});
