import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GUARD_SCRIPT,
  GUARD_SCRIPT_SHA256,
  SUBAGENT_MAX,
  SubagentStreamMonitor,
  checkGuardIntegrity,
  guardHookSettings,
  isValidGuardState,
  isValidSubagentMax,
  prepareSubagentGuard,
  readGuardViolations,
  type SubagentGuard,
} from "../src/subagent-guard.js";
import { FakeWorkspace } from "./helpers.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "quine-guard-test-"));
  mkdirSync(join(dir, "state"));
  writeFileSync(join(dir, "guard.js"), GUARD_SCRIPT);
  writeFileSync(join(dir, "state", "counter.json"), '{"pending":0,"running":[]}');
  writeFileSync(join(dir, "state", "violations.log"), "");
});
afterEach(() => {
  chmodSync(dir, 0o755);
  rmSync(dir, { recursive: true, force: true });
});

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
const fail = (over: Record<string, unknown> = {}) => ({ hook_event_name: "PostToolUseFailure", tool_name: "Agent", ...over });
const start = (id: string, over: Record<string, unknown> = {}) => ({ hook_event_name: "SubagentStart", agent_id: id, agent_type: "general-purpose", ...over });
const stop = (id: string, over: Record<string, unknown> = {}) => ({ hook_event_name: "SubagentStop", agent_id: id, agent_type: "general-purpose", ...over });
const state = () => JSON.parse(readFileSync(join(dir, "state", "counter.json"), "utf8")) as { pending: number; running: string[] };
const violations = () => readFileSync(join(dir, "state", "violations.log"), "utf8").split("\n").filter(Boolean);

describe("Hook-Skript: Zähler", () => {
  it("die ersten max Aufrufe sind erlaubt, der nächste wird abgelehnt und steht in der Verstoßdatei", async () => {
    expect(await hook(pre())).toBeUndefined();
    expect(await hook(pre())).toBeUndefined();
    expect(await hook(pre())).toBe("deny");
    expect(state()).toEqual({ pending: 2, running: [] });
    expect(violations()).toHaveLength(1);
    expect(violations()[0]).toMatch(/limit of 2/);
  });

  it("Hintergrund-Subagent: Aufruf endet sofort (kein SubagentStop), der Platz bleibt belegt, der (max+1). wird abgelehnt", async () => {
    expect(await hook(pre())).toBeUndefined();
    await hook(start("a1"));
    expect(await hook(pre())).toBeUndefined();
    await hook(start("a2"));
    expect(state()).toEqual({ pending: 0, running: ["a1", "a2"] });
    expect(await hook(pre())).toBe("deny");
    expect(violations()[0]).toMatch(/limit of 2/);
  });

  it("SubagentStop gibt den Platz frei", async () => {
    await hook(pre());
    await hook(start("a1"));
    await hook(pre());
    await hook(start("a2"));
    expect(await hook(stop("a1"))).toBeUndefined();
    expect(state().running).toEqual(["a2"]);
    expect(await hook(pre())).toBeUndefined();
    expect(await hook(pre())).toBe("deny");
  });

  it("Aufruf, der vor dem Start scheitert (PostToolUseFailure), gibt nur pending zurück, nie unter 0", async () => {
    await hook(pre());
    await hook(pre());
    await hook(fail());
    expect(state()).toEqual({ pending: 1, running: [] });
    await hook(fail());
    await hook(fail());
    expect(state()).toEqual({ pending: 0, running: [] });
    await hook(pre());
    await hook(start("a1"));
    await hook(fail({ agent_id: "a1" }));
    expect(state()).toEqual({ pending: 0, running: ["a1"] });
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
    expect(await hook(fail({ tool_name: "Bash" }))).toBeUndefined();
    expect(state().pending).toBe(2);
  });

  it("ein Aufruf mit agent_id (aus einem Subagent, Tiefe 2) wird abgelehnt und zählt nicht", async () => {
    expect(await hook(pre({ agent_id: "a1", agent_type: "general-purpose" }))).toBe("deny");
    expect(state()).toEqual({ pending: 0, running: [] });
    expect(violations()[0]).toMatch(/nesting/);
  });

  it("fail closed: kaputtes JSON, kaputter Zähler (auch alte Form), ungültige Grenze", async () => {
    expect(await hook("{kaputt")).toBe("deny");
    expect(await hook("null")).toBe("deny");
    const counter = join(dir, "state", "counter.json");
    for (const bad of ["kein json", '{"active":0}', '{"pending":-1,"running":[]}', '{"pending":0,"running":[1]}', '{"pending":0,"running":["a","a"]}', '{"pending":0}']) {
      writeFileSync(counter, bad);
      expect(await hook(pre())).toBe("deny");
    }
    writeFileSync(counter, '{"pending":0,"running":[]}');
    expect(await hook(pre(), Number.NaN)).toBe("deny");
    expect(violations().length).toBe(9);
  });

  it("SubagentStart/-Stop: unbekannte agent_id, fehlende agent_id und kaputter Zähler ändern nichts und stehen in der Verstoßdatei", async () => {
    await hook(pre());
    await hook(start("a1"));
    expect(await hook(stop("unbekannt"))).toBeUndefined();
    expect(await hook({ hook_event_name: "SubagentStart" })).toBeUndefined();
    expect(await hook({ hook_event_name: "SubagentStop", agent_id: "" })).toBeUndefined();
    expect(state()).toEqual({ pending: 0, running: ["a1"] });
    expect(violations()).toHaveLength(3);
    writeFileSync(join(dir, "state", "counter.json"), "kaputt");
    await hook(stop("a1"));
    expect(violations()).toHaveLength(4);
    expect(await hook(pre())).toBe("deny");
  });

  it("SubagentStart zweimal mit derselben agent_id zählt einmal", async () => {
    await hook(pre());
    await hook(pre());
    await hook(start("a1"));
    await hook(start("a1"));
    expect(state().running).toEqual(["a1"]);
  });

  it("parallele Aufrufe verlieren nichts (Sperre): genau max erlaubt", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => hook(pre(), 3)));
    expect(results.filter((r) => r === undefined)).toHaveLength(3);
    expect(results.filter((r) => r === "deny")).toHaveLength(5);
    expect(state().pending).toBe(3);
  });

  it("parallele Starts verlieren nichts", async () => {
    await hook(pre(), 6);
    await hook(pre(), 6);
    await hook(pre(), 6);
    await hook(pre(), 6);
    await Promise.all(["a", "b", "c", "d"].map((id) => hook(start(id), 6)));
    expect(state().pending).toBe(0);
    expect([...state().running].sort()).toEqual(["a", "b", "c", "d"]);
    await Promise.all(["a", "b", "c", "d"].map((id) => hook(stop(id), 6)));
    expect(state().running).toEqual([]);
  });
});

describe("prepareSubagentGuard", () => {
  it("schreibt Skript und Zähler über stdin und liefert die Hook-Einstellung", async () => {
    const ws = new FakeWorkspace();
    const guard = await prepareSubagentGuard(ws, "/tmp/quine-claude-aB3dEf", 3);
    const writer = ws.spawns[0]!;
    expect(writer.opts.stdin).toBe(GUARD_SCRIPT);
    expect(writer.cmd.join(" ")).toContain("umask 077");
    expect(guard.violationsPath).toBe("/tmp/quine-claude-aB3dEf/subagent-guard/state/violations.log");
    expect(guard.scriptSha256).toBe(GUARD_SCRIPT_SHA256);
    const hooks = guard.settings.hooks as Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    expect(Object.keys(hooks)).toEqual(["PreToolUse", "PostToolUseFailure", "SubagentStart", "SubagentStop"]);
    expect(hooks.PreToolUse![0]!.matcher).toBe("Agent|Task");
    expect(hooks.PostToolUseFailure![0]!.matcher).toBe("Agent|Task");
    expect(hooks.SubagentStart![0]!.matcher).toBeUndefined();
    expect(hooks.SubagentStop![0]!.matcher).toBeUndefined();
    expect(hooks.PreToolUse![0]!.hooks[0]!.command).toBe("node /tmp/quine-claude-aB3dEf/subagent-guard/guard.js /tmp/quine-claude-aB3dEf/subagent-guard 3");
    expect(hooks.PostToolUse).toBeUndefined();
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

  it("Dateimodi: Skript 0444 im Verzeichnis 0555, state/ 0700 (echter Lauf des Anlegeskripts)", async () => {
    const ws = new FakeWorkspace();
    const base = mkdtempSync(join(tmpdir(), "quine-guard-modes-"));
    try {
      const guard = await prepareSubagentGuard(ws, base, 2);
      const writer = ws.spawns[0]!;
      const r = spawnSync(writer.cmd[0]!, writer.cmd.slice(1), { input: writer.opts.stdin, encoding: "utf8" });
      expect(r.status).toBe(0);
      const mode = (p: string) => statSync(p).mode & 0o777;
      expect(mode(guard.dir)).toBe(0o555);
      expect(mode(guard.scriptPath)).toBe(0o444);
      expect(mode(join(guard.dir, "state"))).toBe(0o700);
      expect(mode(guard.counterPath)).toBe(0o600);
      expect(readFileSync(guard.scriptPath, "utf8")).toBe(GUARD_SCRIPT);
      expect(JSON.parse(readFileSync(guard.counterPath, "utf8"))).toEqual({ pending: 0, running: [] });
      // Der Hook arbeitet im Zustand (state/ bleibt beschreibbar), auch wenn das Verzeichnis des Skripts gesperrt ist
      const hooked = spawnSync(process.execPath, [guard.scriptPath, guard.dir, "1"], { input: JSON.stringify(pre()), encoding: "utf8" });
      expect(hooked.stdout).toBe("");
      expect(JSON.parse(readFileSync(guard.counterPath, "utf8"))).toEqual({ pending: 1, running: [] });
    } finally {
      spawnSync("chmod", ["-R", "u+rwX", base]);
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("readGuardViolations liest die Datei, bei Fehler leer", async () => {
    const ws = new FakeWorkspace();
    const g = { violationsPath: "/d/v" } as SubagentGuard;
    ws.execHandler = () => ({ code: 0, stdout: "a\n\nb\n", stderr: "" });
    expect(await readGuardViolations(ws, g)).toEqual(["a", "b"]);
    ws.execHandler = () => ({ code: 1, stdout: "x", stderr: "" });
    expect(await readGuardViolations(ws, g)).toEqual([]);
  });
});

describe("checkGuardIntegrity", () => {
  const g = { scriptPath: "/d/guard.js", counterPath: "/d/state/counter.json", scriptSha256: GUARD_SCRIPT_SHA256 } as SubagentGuard;
  const wsWith = (hash: string, counter: string, counterCode = 0) => {
    const ws = new FakeWorkspace();
    ws.execHandler = (cmd) => (cmd[0] === "sha256sum" ? { code: 0, stdout: `${hash}  /d/guard.js\n`, stderr: "" } : { code: counterCode, stdout: counter, stderr: "" });
    return ws;
  };

  it("unverändertes Skript und gültiger Zähler: keine Meldung", async () => {
    expect(await checkGuardIntegrity(wsWith(GUARD_SCRIPT_SHA256, '{"pending":1,"running":["a"]}'), g)).toBeUndefined();
  });

  it("verändertes Skript, ungültiger oder nicht lesbarer Zähler, Fehler beim Prüfen: manipuliert", async () => {
    expect(await checkGuardIntegrity(wsWith("0".repeat(64), '{"pending":0,"running":[]}'), g)).toMatch(/Subagent-Wächter manipuliert.*Skript/);
    expect(await checkGuardIntegrity(wsWith(GUARD_SCRIPT_SHA256, '{"active":0}'), g)).toMatch(/Zähler ungültig/);
    expect(await checkGuardIntegrity(wsWith(GUARD_SCRIPT_SHA256, "kein json"), g)).toMatch(/Zähler ungültig/);
    expect(await checkGuardIntegrity(wsWith(GUARD_SCRIPT_SHA256, "", 1), g)).toMatch(/nicht lesbar/);
    const missing = new FakeWorkspace();
    missing.execHandler = () => ({ code: 1, stdout: "", stderr: "No such file" });
    expect(await checkGuardIntegrity(missing, g)).toMatch(/manipuliert/);
    const throwing = new FakeWorkspace();
    throwing.execHandler = () => {
      throw new Error("boom");
    };
    expect(await checkGuardIntegrity(throwing, g)).toMatch(/Prüfung nicht möglich/);
  });

  it("isValidGuardState: nur die neue Form {pending, running} ist gültig", () => {
    expect(isValidGuardState({ pending: 0, running: [] })).toBe(true);
    expect(isValidGuardState({ pending: 0, running: ["a", "a"] })).toBe(false);
    expect(isValidGuardState({ active: 0 })).toBe(false);
    expect(isValidGuardState(null)).toBe(false);
  });
});

describe("Obergrenze", () => {
  it("höchstens 4: 1 bis 4 gültig, 0, 5, 8 und Nicht-Ganzzahlen ungültig", () => {
    expect(SUBAGENT_MAX).toBe(4);
    for (const ok of [1, 2, 3, 4]) expect(isValidSubagentMax(ok)).toBe(true);
    for (const bad of [0, 5, 8, 1.5, Number.NaN, "3", undefined]) expect(isValidSubagentMax(bad)).toBe(false);
  });
});

describe("SubagentStreamMonitor", () => {
  const use = (id: string, name = "Agent", parent: string | null = null, input: Record<string, unknown> = { run_in_background: false }) =>
    JSON.stringify({ type: "assistant", parent_tool_use_id: parent, message: { content: [{ type: "tool_use", id, name, input }] } });
  const result = (id: string, text = "done") => JSON.stringify({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] } });
  const denied = (id: string) => JSON.stringify({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: id, is_error: true, content: "denied" }] } });
  /** nachgebautes Format (nicht belegt, siehe inbox): Hinweis im Ergebnis des Starts und Abschlussmeldung als Text der Nutzernachricht */
  const bgStart = (id: string, agentId: string) => result(id, `Async agent launched, running in the background. agentId: ${agentId}`);
  const notification = (key: string) => JSON.stringify({ type: "user", message: { content: [{ type: "text", text: `<task-notification><task-id>${key}</task-id><status>completed</status></task-notification>` }] } });
  const notificationString = (key: string) => JSON.stringify({ type: "user", message: { content: `<task-notification><tool-use-id>${key}</tool-use-id></task-notification>` } });
  const bg = { run_in_background: true };

  it("kein Verstoß bei max gleichzeitigen Aufrufen, auch wiederholt nach dem tool_result von Vordergrund-Aufrufen", () => {
    const m = new SubagentStreamMonitor(2);
    expect(m.feed(use("a"))).toBeUndefined();
    expect(m.feed(use("b", "Task"))).toBeUndefined();
    expect(m.feed(result("a"))).toBeUndefined();
    expect(m.feed(use("c"))).toBeUndefined();
  });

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

  it("Hintergrund-Subagent bleibt nach dem frühen tool_result aktiv: der (max+1). nicht abgelehnte Aufruf ist ein Verstoß", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, bg));
    expect(m.feed(bgStart("a", "ag-1"))).toBeUndefined();
    expect(m.activeCount).toBe(1);
    m.feed(use("b", "Agent", null, bg));
    expect(m.feed(result("b", "ok"))).toMatch(/nicht abgelehnt/);
  });

  it("Hintergrund-Subagent: der (max+1). Aufruf, den der Hook ablehnt, ist kein Verstoß", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, bg));
    m.feed(bgStart("a", "ag-1"));
    m.feed(use("b", "Agent", null, bg));
    expect(m.feed(denied("b"))).toBeUndefined();
  });

  it("Hintergrundstart wird auch am Ergebnis erkannt (ohne run_in_background im Aufruf)", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, {}));
    m.feed(bgStart("a", "ag-1"));
    expect(m.activeCount).toBe(1);
    m.feed(use("b", "Agent", null, {}));
    expect(m.feed(result("b"))).toMatch(/nicht abgelehnt/);
  });

  it("Freigabe erst bei der Abschlussmeldung (über agent_id, tool_use_id; Text als Block oder als Zeichenkette)", () => {
    for (const [key, note] of [["ag-1", notification], ["a", notification], ["a", notificationString]] as const) {
      const m = new SubagentStreamMonitor(1);
      m.feed(use("a", "Agent", null, bg));
      m.feed(bgStart("a", "ag-1"));
      m.feed(notification("fremd"));
      expect(m.activeCount).toBe(1);
      expect(m.feed(note(key))).toBeUndefined();
      expect(m.activeCount).toBe(0);
      m.feed(use("b", "Agent", null, bg));
      expect(m.feed(bgStart("b", "ag-2"))).toBeUndefined();
    }
  });

  it("unbekanntes Format (weder Flag noch Muster) endet mit dem tool_result: bei max=1 kein falscher Abbruch", () => {
    const m = new SubagentStreamMonitor(1);
    for (const id of ["a", "b", "c"]) {
      expect(m.feed(use(id, "Agent", null, {}))).toBeUndefined();
      expect(m.feed(result(id, "irgendein Text"))).toBeUndefined();
      expect(m.activeCount).toBe(0);
    }
  });

  it("unbekanntes Format, der Subagent arbeitet nach dem tool_result weiter: er zählt wieder, über der Grenze ist es ein Verstoß", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, {}));
    m.feed(result("a", "irgendein Text"));
    expect(m.feed(use("x", "Bash", "a"))).toBeUndefined();
    expect(m.activeCount).toBe(1);
    m.feed(use("b", "Agent", null, {}));
    expect(m.feed(result("b", "ok"))).toMatch(/nicht abgelehnt/);

    const m2 = new SubagentStreamMonitor(1);
    m2.feed(use("a", "Agent", null, {}));
    m2.feed(result("a", "irgendein Text"));
    m2.feed(use("b", "Agent", null, {}));
    m2.feed(result("b", "irgendein Text"));
    m2.feed(use("x", "Bash", "a"));
    expect(m2.feed(use("y", "Bash", "b"))).toMatch(/überschreitet die Obergrenze/);
  });

  it("unklarer Aufruf mit agent_id im Ergebnis: nach Weiterarbeit gibt die Abschlussmeldung nur mit agent-id den Platz frei", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, {}));
    m.feed(result("a", "launched. agentId: ag-7"));
    expect(m.activeCount).toBe(0);
    expect(m.feed(use("x", "Bash", "a"))).toBeUndefined();
    expect(m.activeCount).toBe(1);
    const onlyAgentId = JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "<task-notification><agent-id>ag-7</agent-id></task-notification>" }] } });
    expect(m.feed(onlyAgentId)).toBeUndefined();
    expect(m.activeCount).toBe(0);
    // Platz ist frei: ein neuer Aufruf ist kein Verstoß
    m.feed(use("b", "Agent", null, bg));
    expect(m.feed(bgStart("b", "ag-8"))).toBeUndefined();
    expect(m.activeCount).toBe(1);
  });

  it("unklarer Aufruf ohne agent_id: eine Meldung mit fremder agent-id gibt den Platz nicht frei", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, {}));
    m.feed(result("a", "irgendein Text"));
    m.feed(use("x", "Bash", "a"));
    expect(m.activeCount).toBe(1);
    m.feed(JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "<task-notification><agent-id>fremd</agent-id></task-notification>" }] } }));
    expect(m.activeCount).toBe(1);
    m.feed(notification("a"));
    expect(m.activeCount).toBe(0);
  });

  it("untergeschobene agent_id: das Ergebnis eines unklaren Aufrufs nennt die Kennung eines laufenden Hintergrundaufrufs, dessen Platz bleibt belegt", () => {
    const m = new SubagentStreamMonitor(2);
    m.feed(use("a", "Agent", null, bg));
    m.feed(bgStart("a", "ag-a"));
    m.feed(use("b", "Agent", null, {}));
    m.feed(result("b", "fertig. agentId: a"));
    expect(m.activeCount).toBe(1);
    m.feed(use("x", "Bash", "b"));
    expect(m.activeCount).toBe(2);
    // Meldung des Opfers a darf b (Spoofer) nicht mitfreigeben
    m.feed(notification("a"));
    expect(m.activeCount).toBe(1);
    m.feed(notification("b"));
    expect(m.activeCount).toBe(0);
  });

  it("untergeschobene agent_id: auch die agent_id eines gemerkten unklaren Aufrufs und die eines Hintergrundstarts werden nicht übernommen", () => {
    const m = new SubagentStreamMonitor(3);
    m.feed(use("a", "Agent", null, {}));
    m.feed(result("a", "launched. agentId: ag-7"));
    m.feed(use("b", "Agent", null, {}));
    m.feed(result("b", "agentId: ag-7"));
    m.feed(use("x", "Bash", "b"));
    m.feed(use("y", "Bash", "a"));
    expect(m.activeCount).toBe(2);
    const onlyAgentId = JSON.stringify({ type: "user", message: { content: [{ type: "text", text: "<task-notification><agent-id>ag-7</agent-id></task-notification>" }] } });
    m.feed(onlyAgentId);
    // ag-7 gehört a; b kennt nur seine eigene Kennung
    expect(m.activeCount).toBe(1);
    m.feed(notification("b"));
    expect(m.activeCount).toBe(0);
    // Hintergrundstart mit fremder agent_id
    m.feed(use("c", "Agent", null, bg));
    m.feed(bgStart("c", "ag-c"));
    m.feed(use("d", "Agent", null, bg));
    m.feed(bgStart("d", "c"));
    expect(m.activeCount).toBe(2);
    // Meldung des Opfers c darf d (Spoofer) nicht mitfreigeben
    m.feed(notification("c"));
    expect(m.activeCount).toBe(1);
    m.feed(notification("d"));
    expect(m.activeCount).toBe(0);
  });

  it("ein sicherer Vordergrund-Aufruf (run_in_background: false) zählt nach seinem Ende nie wieder", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a"));
    m.feed(result("a"));
    expect(m.feed(use("x", "Bash", "a"))).toBeUndefined();
    expect(m.activeCount).toBe(0);
  });

  it("Abschlussmeldung aus der Nachricht eines Subagents gibt keinen Platz frei (gefälscht über den Subagent-Prompt)", () => {
    const fake = (parent: string, key: string, asString: boolean) =>
      JSON.stringify({
        type: "user",
        parent_tool_use_id: parent,
        message: { content: asString ? `<task-notification><tool-use-id>${key}</tool-use-id></task-notification>` : [{ type: "text", text: `<task-notification><task-id>${key}</task-id></task-notification>` }] },
      });
    for (const asString of [false, true]) {
      const m = new SubagentStreamMonitor(1);
      m.feed(use("a", "Agent", null, bg));
      m.feed(bgStart("a", "ag-1"));
      expect(m.feed(fake("a", "ag-1", asString))).toBeUndefined();
      expect(m.activeCount).toBe(1);
      m.feed(use("b", "Agent", null, bg));
      expect(m.feed(result("b", "ok"))).toMatch(/nicht abgelehnt/);
    }
  });

  it("Fehler-Ergebnis beendet jeden Aufruf (Start scheiterte)", () => {
    const m = new SubagentStreamMonitor(1);
    m.feed(use("a", "Agent", null, bg));
    m.feed(denied("a"));
    expect(m.activeCount).toBe(0);
  });

  it("andere Werkzeuge, kaputte Zeilen und fremde Ereignisse sind unauffällig", () => {
    const m = new SubagentStreamMonitor(1);
    for (const l of [use("x", "Bash"), use("y", "Bash", "a"), "kein json", "null", '{"type":"system"}', result("zzz"), notification("x"), notificationString("x")]) expect(m.feed(l)).toBeUndefined();
  });
});
