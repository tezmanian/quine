import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { AUTH_SECRET, CodexAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS, scrub } from "../src/adapter.js";
import { FakeWorkspace, collect, fixtureLines, task, until } from "./helpers.js";

const ACCESS = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ0ZXN0LW5pY2h0LWVjaHQifQ.signatur-nicht-echt";
const REFRESH = "rt_nicht-echter-refresh-token-1234567890";
const AUTH = JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: ACCESS, refresh_token: REFRESH }, last_refresh: "2026-12-12T00:00:00Z" });
const HOME = "/tmp/quine-codex-aB3dEf";

function make(over: { auth?: string | undefined; timeoutMs?: number } = {}) {
  return new CodexAdapter({ secrets: async () => ("auth" in over ? over.auth : AUTH), ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }) });
}
function plays(ws: FakeWorkspace, fixture: string, code = 0): void {
  ws.spawnHandler = (proc) => {
    proc.push(...fixtureLines(fixture));
    proc.end(code);
  };
}
const done = (events: AgentEvent[]) => events.filter((e) => e.type === "done");

describe("detect", () => {
  it("Abo nur mit gesetztem Secret", async () => {
    expect(await make().detect()).toEqual({ installed: true, version: DEFAULT_IMAGE_VERSION, auth: "subscription" });
    expect(await make({ auth: undefined }).detect()).toEqual({ installed: false, auth: "none" });
    expect(await make({ auth: "" }).detect()).toEqual({ installed: false, auth: "none" });
  });
});

describe("run", () => {
  it("erfolgreicher Lauf: Anmeldung nur als Datei im tmp-CODEX_HOME, nie in Befehlszeile oder Umgebung, danach gelöscht", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-command-file");
    const events = await collect(make().run(task({ model: "gpt-x", effort: "low" }), ws));
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "README-test.md ist angelegt." });
    expect(done(events)).toHaveLength(1);

    const writer = ws.spawns.find((p) => p.cmd[0] === "sh")!;
    expect(writer.cmd.join(" ")).toContain(`${HOME}/auth.json`);
    expect(writer.opts.stdin).toBe(AUTH);
    const codex = ws.codex!;
    expect(codex.opts.stdin).toBe(task().prompt);
    expect(codex.opts.env).toEqual({ CODEX_HOME: HOME, NO_COLOR: "1" });
    expect(codex.opts.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    for (const p of ws.spawns) {
      const visible = [...p.cmd, JSON.stringify(p.opts.env ?? {})].join(" ");
      expect(visible).not.toContain(ACCESS);
      expect(visible).not.toContain(REFRESH);
    }
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
    expect(ws.execCalls[0]?.cmd[0]).toBe("mktemp");
  });

  it("MCP-Konfiguration geht als config.toml über stdin", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-command-file");
    await collect(make().run(task({ mcpServers: { a: { command: "node", env: { T: "geheim-wert-1" } } } }), ws));
    const writer = ws.spawns.filter((p) => p.cmd[0] === "sh").find((p) => p.cmd.join(" ").includes("config.toml"))!;
    expect(writer.opts.stdin).toContain("geheim-wert-1");
    expect(ws.codex!.cmd.join(" ")).not.toContain("geheim-wert-1");
  });

  it("Secret fehlt, ist kein JSON oder Prompt leer: done ok=false ohne Prozess", async () => {
    for (const [a, t] of [
      [make({ auth: undefined }), task()],
      [make({ auth: "kein json" }), task()],
      [make(), task({ prompt: "  " })],
    ] as const) {
      const ws = new FakeWorkspace();
      const events = await collect(a.run(t, ws));
      expect(events).toEqual([{ type: "done", ok: false, summary: expect.any(String) }]);
      expect(ws.spawns).toHaveLength(0);
      expect(ws.execCalls).toHaveLength(0);
    }
  });

  it("ungültiges Modell: done ok=false, nichts in der Sandbox angelegt", async () => {
    const ws = new FakeWorkspace();
    const events = await collect(make().run(task({ model: "a b" }), ws));
    expect(events).toEqual([{ type: "done", ok: false, summary: expect.stringContaining("Modellname ungültig") }]);
    expect(ws.execCalls).toHaveLength(0);
  });

  it("doppelter Lauf derselben runId wird abgelehnt", async () => {
    const ws = new FakeWorkspace();
    const a = make();
    const first = a.run(task(), ws);
    const p1 = first.next();
    await until(() => ws.codex);
    const events = await collect(a.run(task(), new FakeWorkspace()));
    expect(events).toEqual([{ type: "done", ok: false, summary: expect.stringContaining("läuft bereits") }]);
    await a.cancel(task().runId);
    await p1;
    await collect(first);
  });

  it("Exitcode ≠ 0 ohne Ergebnis, Zeitlimit (124): genau ein done ok=false", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "real-no-network", 124);
    const events = await collect(make({ timeoutMs: 60_000 }).run(task(), ws));
    expect(ws.codex!.opts.timeoutMs).toBe(60_000);
    expect(done(events)).toEqual([{ type: "done", ok: false, summary: "Zeitlimit erreicht, codex wurde beendet" }]);
  });

  it("cancel beendet den Prozess über kill(): done ok=false, Aufräumen", async () => {
    const ws = new FakeWorkspace();
    const a = make();
    const events: AgentEvent[] = [];
    const running = (async () => {
      for await (const e of a.run(task(), ws)) events.push(e);
    })();
    const proc = await until(() => ws.codex);
    await a.cancel(task().runId);
    await running;
    expect(proc.killed).toBeGreaterThan(0);
    expect(events).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
  });

  it("scrub: Tokens aus auth.json und JWT-/sk-Muster verschwinden aus allen Texten nach außen", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      proc.push(JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: `Token ${REFRESH} und ${ACCESS}` } }));
      proc.push(JSON.stringify({ type: "turn.failed", error: { message: `abgelehnt: ${REFRESH}` } }));
      proc.end(1);
    };
    const events = await collect(make().run(task(), ws));
    const text = JSON.stringify(events);
    expect(text).not.toContain(REFRESH);
    expect(text).not.toContain(ACCESS);
    expect(text).toContain("***");
    expect(scrub("sk-abcdefghijklmnopqrstuv x", undefined)).toBe("*** x");
  });

  it("Skills und Subagents: Hinweis, keine Wirkung", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-command-file");
    const events = await collect(make().run({ ...task({ skills: { mode: "all" } }), subagents: { max: 3 } } as ReturnType<typeof task>, ws));
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Skills: vom Plugin nicht unterstützt") });
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Subagents: vom Plugin nicht unterstützt") });
  });
});
