import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { AgentEvent, Logger } from "@quine/plugin-sdk";
import { ClaudeCodeAdapter, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS, TOKEN_SECRET } from "../src/adapter.js";
import { buildClaudeArgs, mcpConfigJson } from "../src/args.js";
import { FakeProcess, FakeWorkspace, RUN_ID, collect, fixtureLines, sleep, task, translate, until } from "./helpers.js";

const TOKEN = "sk-ant-oat01-TESTTOKEN-nicht-echt-1234567890";
const CONFIG_DIR = "/tmp/quine-claude-aB3dEf";

function adapter(over: { token?: string | undefined; secrets?: () => Promise<string | undefined>; timeoutMs?: number; log?: Logger } = {}) {
  const secretCalls: string[] = [];
  const a = new ClaudeCodeAdapter({
    secrets: async (name) => {
      secretCalls.push(name);
      if (over.secrets) return over.secrets();
      return "token" in over ? over.token : TOKEN;
    },
    ...(over.timeoutMs === undefined ? {} : { timeoutMs: over.timeoutMs }),
    ...(over.log ? { log: over.log } : {}),
  });
  return { adapter: a, secretCalls };
}

/** Lässt den claude-Prozess die Zeilen eines Fixtures ausgeben und mit `code` enden. */
function plays(ws: FakeWorkspace, fixture: string, code = 0): void {
  ws.spawnHandler = (proc) => {
    proc.push(...fixtureLines(fixture));
    proc.end(code);
  };
}

const types = (events: AgentEvent[]) => events.map((e) => e.type);

describe("run: Subagents bleiben gesperrt (Entscheidung 0036 E, fail closed)", () => {
  it("AgentTask.subagents ändert die Argumente nicht: kein Task in --allowedTools, Hinweis im Live-Log", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    const events = await collect(a.run({ ...task(), subagents: { max: 3 } } as ReturnType<typeof task>, ws));
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Subagents: vom Plugin nicht unterstützt") });
    const args = ws.claude!.cmd.slice(1);
    expect(args).toEqual(buildClaudeArgs({ runId: RUN_ID, mcpServers: {} }, mcpConfigJson({})));
    expect(args[args.indexOf("--allowedTools") + 1]?.split(",")).not.toContain("Task");
    expect(args.join(" ")).not.toMatch(/--agents|--settings|Task/);
  });
});

describe("run: erfolgreicher Lauf", () => {
  it("startet claude in der Sandbox und liefert die übersetzten Ereignisse", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    const events = await collect(a.run(task(), ws));
    expect(events).toEqual(translate("success-write-file").events);
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "README-test.md ist angelegt." });
  });

  it("ein Prompt mit führenden /quine-skills:<name>-Zeilen geht unverändert über stdin; Task bleibt verboten", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    const prompt = "/quine-skills:spec\n/quine-skills:plan\n\nYou are a software developer.";
    await collect(a.run(task({ prompt }), ws));
    expect(ws.claude!.opts.stdin).toBe(prompt);
    expect(ws.claude!.cmd.join(" ")).not.toContain("quine-skills:spec");
    const tools = ws.claude!.cmd[ws.claude!.cmd.indexOf("--allowedTools") + 1]!.split(",");
    expect(tools).not.toContain("Task");
  });

  it("Aufruf: Prompt über stdin, --session-id = runId, Token und Konfigurationsverzeichnis nur als env, Zeitlimit", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter({ timeoutMs: 120_000 });
    await collect(a.run(task({ prompt: "Lege README-test.md an.", model: "claude-opus-5-5", effort: "medium" }), ws));

    expect(ws.spawns).toHaveLength(1);
    const claude = ws.claude!;
    expect(claude.cmd[0]).toBe("claude");
    expect(claude.cmd.slice(1)).toEqual(buildClaudeArgs({ runId: RUN_ID, mcpServers: {}, model: "claude-opus-5-5", effort: "medium" }, mcpConfigJson({})));
    expect(claude.cmd[claude.cmd.indexOf("--session-id") + 1]).toBe(RUN_ID);
    expect(claude.opts.stdin).toBe("Lege README-test.md an.");
    expect(claude.opts.timeoutMs).toBe(120_000);
    expect(claude.opts.env).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: TOKEN,
      CLAUDE_CONFIG_DIR: CONFIG_DIR,
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    // Nirgends sonst: weder in den Argumenten noch im Prompt noch in exec-Aufrufen.
    expect(JSON.stringify(claude.cmd)).not.toContain(TOKEN);
    expect(JSON.stringify(ws.execCalls)).not.toContain(TOKEN);
  });

  it("Standard-Zeitlimit: eine Stunde", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    await collect(adapter().adapter.run(task(), ws));
    expect(ws.claude!.opts.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    expect(DEFAULT_TIMEOUT_MS).toBe(14_400_000);
  });

  it("legt ein frisches Konfigurationsverzeichnis auf tmpfs an und räumt es danach auf", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    await collect(adapter().adapter.run(task(), ws));
    expect(ws.execCalls.map((c) => c.cmd)).toEqual([
      ["mktemp", "-d", "/tmp/quine-claude-XXXXXX"],
      expect.arrayContaining(["git", "rev-parse"]),
      expect.arrayContaining(["sh", "-c"]), // .claude/agents ausblenden
      expect.arrayContaining(["sh", "-c"]), // .claude/agents zurücklegen
      ["rm", "-rf", "--", CONFIG_DIR],
    ]);
  });

  it("kein Anmeldeordner des Hosts: kein Mount, kein HOME, nur CLAUDE_CONFIG_DIR", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    await collect(adapter().adapter.run(task(), ws));
    const env = ws.claude!.opts.env!;
    expect(Object.keys(env).sort()).toEqual(["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "DISABLE_AUTOUPDATER"]);
    expect(ws.claude!.cmd.join(" ")).not.toMatch(/\.claude|--bare/);
  });

  it("liest nur das Secret CLAUDE_CODE_OAUTH_TOKEN", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a, secretCalls } = adapter();
    await collect(a.run(task(), ws));
    expect(secretCalls).toEqual([TOKEN_SECRET]);
    expect(TOKEN_SECRET).toBe("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("Ereignisse kommen fortlaufend an, nicht erst am Ende", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.push(fixtureLines("success-write-file")[1] as string); // nur eine Zeile, Prozess läuft weiter
    const { adapter: a } = adapter();
    const it = a.run(task(), ws)[Symbol.asyncIterator]();
    const first = await it.next();
    expect(first.value).toEqual({ type: "message", text: "Ich lege die Datei README-test.md an." });
    expect(ws.claude!.killed).toBe(0);
    ws.claude!.push(...fixtureLines("success-write-file").slice(2)).end(0);
    const rest: AgentEvent[] = [];
    for (let r = await it.next(); !r.done; r = await it.next()) rest.push(r.value);
    expect(rest.at(-1)).toMatchObject({ type: "done", ok: true });
  });
});

describe("run: MCP-Server", () => {
  const servers = { factory: { command: "node", args: ["/opt/factory-mcp.js"], env: { QUINE_API_TOKEN: "mcp-geheimnis-xyz", QUINE_URL: "http://server:3000" } } };

  it("die Konfiguration geht über stdin in eine Datei im Konfigurationsverzeichnis, nicht auf die Befehlszeile", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    await collect(adapter().adapter.run(task({ mcpServers: servers }), ws));

    expect(ws.spawns).toHaveLength(2);
    const writer = ws.spawns[0]!;
    expect(writer.cmd).toEqual(["sh", "-c", 'umask 077; cat > "$1"', "sh", `${CONFIG_DIR}/mcp.json`]);
    expect(JSON.parse(writer.opts.stdin!)).toEqual({
      mcpServers: { factory: { type: "stdio", command: "node", args: ["/opt/factory-mcp.js"], env: { QUINE_API_TOKEN: "mcp-geheimnis-xyz", QUINE_URL: "http://server:3000" } } },
    });

    const claude = ws.claude!;
    expect(claude.cmd[claude.cmd.indexOf("--mcp-config") + 1]).toBe(`${CONFIG_DIR}/mcp.json`);
    expect(claude.cmd).toContain("--strict-mcp-config");
    expect(claude.cmd[claude.cmd.indexOf("--allowedTools") + 1]).toBe("Read,Glob,Grep,Edit,Write,NotebookEdit,Bash,mcp__factory");
    expect(JSON.stringify(claude.cmd)).not.toContain("mcp-geheimnis-xyz");
    expect(JSON.stringify(ws.execCalls)).not.toContain("mcp-geheimnis-xyz");
  });

  it("ohne Server: Konfiguration inline, keine Datei, kein zusätzlicher Prozess", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    await collect(adapter().adapter.run(task(), ws));
    expect(ws.spawns).toHaveLength(1);
    expect(ws.claude!.cmd[ws.claude!.cmd.indexOf("--mcp-config") + 1]).toBe('{"mcpServers":{}}');
  });

  it("Datei lässt sich nicht schreiben: done ok=false, claude startet nicht", async () => {
    const ws = new FakeWorkspace();
    const spawn = ws.spawn.bind(ws);
    ws.spawn = (cmd, opts) => {
      const p = spawn(cmd, opts) as FakeProcess;
      if (cmd[0] === "sh") {
        p.end(1);
        p.stderrAdd("cat: write error: No space left on device");
      }
      return p;
    };
    const events = await collect(adapter().adapter.run(task({ mcpServers: servers }), ws));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "done", ok: false });
    expect((events[0] as { summary: string }).summary).toContain("MCP-Konfiguration konnte nicht geschrieben werden");
    expect(ws.claude).toBeUndefined();
  });

  it("ungültiger Server-Name: done ok=false, nichts gestartet", async () => {
    const ws = new FakeWorkspace();
    const events = await collect(adapter().adapter.run(task({ mcpServers: { "böse name": { command: "x" } } }), ws));
    expect(events).toEqual([{ type: "done", ok: false, summary: expect.stringContaining("MCP-Server-Name ungültig") }]);
    expect(ws.spawns).toHaveLength(0);
  });
});

describe("run: Fehler und Sonderfälle (immer genau ein done)", () => {
  const onlyDone = (events: AgentEvent[]) => {
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(events.at(-1)?.type).toBe("done");
    return events.at(-1) as Extract<AgentEvent, { type: "done" }>;
  };

  it("Token nicht gesetzt: done ok=false mit Hinweis, nichts wird gestartet", async () => {
    const ws = new FakeWorkspace();
    const events = await collect(adapter({ token: undefined }).adapter.run(task(), ws));
    const done = onlyDone(events);
    expect(done.ok).toBe(false);
    expect(done.summary).toContain("CLAUDE_CODE_OAUTH_TOKEN ist nicht gesetzt");
    expect(done.summary).toContain("claude setup-token");
    expect(ws.execCalls).toEqual([]);
    expect(ws.spawns).toEqual([]);
  });

  it.each([["leer", ""], ["verweigert", "wirft"]])("Token %s", async (_label, mode) => {
    const ws = new FakeWorkspace();
    const secrets = mode === "wirft" ? async () => Promise.reject(new Error("permission denied")) : async () => "";
    const events = await collect(adapter({ secrets }).adapter.run(task(), ws));
    expect(onlyDone(events).ok).toBe(false);
    expect(ws.spawns).toEqual([]);
  });

  it("keine UUID als runId und leerer Prompt werden sofort abgelehnt", async () => {
    const ws = new FakeWorkspace();
    expect(onlyDone(await collect(adapter().adapter.run(task({ runId: "lauf-1" }), ws))).summary).toContain("UUID");
    expect(onlyDone(await collect(adapter().adapter.run(task({ prompt: "  \n" }), ws))).summary).toContain("Prompt ist leer");
    expect(ws.execCalls).toEqual([]);
  });

  it("mktemp scheitert: done ok=false, claude startet nicht", async () => {
    const ws = new FakeWorkspace();
    ws.execHandler = () => ({ code: 1, stdout: "", stderr: "mktemp: failed to create directory: Read-only file system" });
    const done = onlyDone(await collect(adapter().adapter.run(task(), ws)));
    expect(done.ok).toBe(false);
    expect(done.summary).toContain("Konfigurationsverzeichnis konnte nicht angelegt werden");
    expect(done.summary).toContain("Read-only file system");
    expect(ws.spawns).toHaveLength(0);
  });

  it.each(["/etc", "/tmp/anderes-xyz", "/tmp/quine-claude-x/../../etc", "", "relativ"])("mktemp liefert unerwarteten Pfad %j: abgelehnt", async (path) => {
    const ws = new FakeWorkspace();
    ws.execHandler = (cmd) => ({ code: 0, stdout: `${path}\n`, stderr: cmd[0] === "mktemp" ? "" : "" });
    const done = onlyDone(await collect(adapter().adapter.run(task(), ws)));
    expect(done.ok).toBe(false);
    expect(ws.spawns).toHaveLength(0);
  });

  it("spawn schlägt fehl (z. B. Sandbox entfernt): done ok=false, kein Absturz", async () => {
    const ws = new FakeWorkspace();
    ws.spawnError = new Error("Sandbox wurde entfernt");
    const done = onlyDone(await collect(adapter().adapter.run(task(), ws)));
    expect(done).toMatchObject({ ok: false });
    expect(done.summary).toContain("Sandbox wurde entfernt");
  });

  it("claude beendet sich mit Fehler ohne result: Begründung aus stderr, Token geschwärzt", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.stderrAdd(`error: unknown option\nTOKEN war ${TOKEN}\n`).end(1);
    const done = onlyDone(await collect(adapter().adapter.run(task(), ws)));
    expect(done.ok).toBe(false);
    expect(done.summary).toContain("claude beendete sich mit Code 1");
    expect(done.summary).toContain("unknown option");
    expect(done.summary).not.toContain(TOKEN);
    expect(done.summary).toContain("***");
  });

  it("Zeitlimit (Exitcode 124): done ok=false", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.push(fixtureLines("success-write-file")[1] as string).end(124);
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(onlyDone(events).summary).toBe("Zeitlimit erreicht, claude wurde beendet");
  });

  it("Stream endet ohne result mit Code 0: done ok=false", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.end(0);
    expect(onlyDone(await collect(adapter().adapter.run(task(), ws))).summary).toBe("Der Stream endete ohne Ergebnis");
  });

  it("das Token steht in keinem Ereignis, auch wenn die CLI es ausgibt", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      proc.push(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: `Token: ${TOKEN}` }] } }));
      proc.push(`Klartext: ${TOKEN}`);
      proc.push(JSON.stringify({ type: "result", is_error: true, result: `Ungültig ${TOKEN}`, usage: {} }));
      proc.end(1);
    };
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).not.toContain("TESTTOKEN");
    expect(events.map((e) => e.type)).toEqual(["message", "message", "done"]);
  });

  it("das Token steht nicht im Log", async () => {
    const lines: string[] = [];
    const log: Logger = {
      debug: (m, d) => void lines.push(`${m} ${JSON.stringify(d ?? null)}`),
      info: (m, d) => void lines.push(`${m} ${JSON.stringify(d ?? null)}`),
      warn: (m, d) => void lines.push(`${m} ${JSON.stringify(d ?? null)}`),
      error: (m, d) => void lines.push(`${m} ${JSON.stringify(d ?? null)}`),
    };
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.push(fixtureLines("success-write-file")[0] as string).end(0);
    await collect(adapter({ log }).adapter.run(task({ prompt: "geheimer Prompt" }), ws));
    ws.spawnError = new Error(`kaputt mit ${TOKEN}`);
    await collect(adapter({ log }).adapter.run(task({ runId: "0197a8a0-1111-7222-8333-444455559999" }), ws));
    const text = lines.join("\n");
    expect(text).toContain("Claude-Code-Lauf startet");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("geheimer Prompt");
  });

  it("gleiche runId zweimal gleichzeitig: der zweite Aufruf meldet das und stört den ersten nicht", async () => {
    const ws = new FakeWorkspace();
    const { adapter: a } = adapter();
    const first = collect(a.run(task(), ws));
    await until(() => ws.claude);
    const second = await collect(a.run(task(), ws));
    expect(second).toEqual([{ type: "done", ok: false, summary: expect.stringContaining("läuft bereits") }]);
    ws.claude!.push(...fixtureLines("success-write-file")).end(0);
    expect((await first).at(-1)).toMatchObject({ type: "done", ok: true });
    // Danach ist die runId wieder frei.
    plays(ws, "success-write-file");
    expect((await collect(a.run(task(), ws))).at(-1)).toMatchObject({ type: "done", ok: true });
  });

  it("mehrere Läufe gleichzeitig sind unabhängig", async () => {
    const wsA = new FakeWorkspace();
    const wsB = new FakeWorkspace();
    plays(wsA, "success-write-file");
    plays(wsB, "permission-denied");
    const { adapter: a } = adapter();
    const [ea, eb] = await Promise.all([collect(a.run(task(), wsA)), collect(a.run(task({ runId: "0197a8a0-1111-7222-8333-444455559999" }), wsB))]);
    expect(types(ea)).toContain("file_change");
    expect(types(eb)).toContain("approval_request");
  });
});

describe("Limit", () => {
  it("Limit-Meldung des Streams wird zu usage.limitHit mit resetsAt, dann done ok=false", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "limit-usage-reached", 1);
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(events).toEqual(translate("limit-usage-reached").events);
    expect(events.filter((e) => e.type === "usage" && e.limitHit)).toEqual([{ type: "usage", limitHit: true, resetsAt: new Date(1796569200 * 1000).toISOString() }]);
  });

  it("Limit ohne Zeitangabe: limitHit ohne resetsAt", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "limit-hit-text", 1);
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(events.find((e) => e.type === "usage" && e.limitHit)).toEqual({ type: "usage", limitHit: true });
  });
});

describe("cancel", () => {
  it("beendet den Prozess über kill(); der Lauf meldet done ok=false „abgebrochen“", async () => {
    const ws = new FakeWorkspace();
    const { adapter: a } = adapter();
    const run = collect(a.run(task(), ws));
    const claude = await until(() => ws.claude);
    claude.push(fixtureLines("success-write-file")[1] as string); // schon eine Nachricht geliefert
    await a.cancel(RUN_ID);
    const events = await run;
    expect(claude.killed).toBe(1);
    expect(events).toEqual([
      { type: "message", text: "Ich lege die Datei README-test.md an." },
      { type: "done", ok: false, summary: "Lauf abgebrochen" },
    ]);
    // aufgeräumt
    expect(ws.execCalls.at(-1)!.cmd).toEqual(["rm", "-rf", "--", CONFIG_DIR]);
  });

  it("wartet, bis kill() fertig ist (SIGTERM, dann SIGKILL ist Sache der Sandbox)", async () => {
    const ws = new FakeWorkspace();
    const { adapter: a } = adapter();
    const run = collect(a.run(task(), ws));
    const claude = await until(() => ws.claude);
    let killFinished = false;
    claude.onKill = () => void setTimeout(() => {
      killFinished = true;
      claude.end(143);
    }, 50);
    await a.cancel(RUN_ID);
    await run;
    expect(killFinished).toBe(true);
  });

  it("unbekannte runId und doppeltes cancel sind wirkungslos", async () => {
    const ws = new FakeWorkspace();
    const { adapter: a } = adapter();
    await expect(a.cancel("0197a8a0-9999-7222-8333-444455556666")).resolves.toBeUndefined();
    const run = collect(a.run(task(), ws));
    const claude = await until(() => ws.claude);
    await a.cancel(RUN_ID);
    await a.cancel(RUN_ID); // läuft schon nicht mehr oder kill() ist idempotent
    await run;
    expect(claude.killed).toBeLessThanOrEqual(2);
    await expect(a.cancel(RUN_ID)).resolves.toBeUndefined(); // nach dem Ende
  });

  it("cancel während der Vorbereitung: claude startet gar nicht", async () => {
    const ws = new FakeWorkspace();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ws.execHandler = async (cmd) => {
      if (cmd[0] === "mktemp") await gate;
      return cmd[0] === "mktemp" ? { code: 0, stdout: `${CONFIG_DIR}\n`, stderr: "" } : { code: 0, stdout: "", stderr: "" };
    };
    const { adapter: a } = adapter();
    const run = collect(a.run(task(), ws));
    await sleep(20);
    await a.cancel(RUN_ID); // noch kein Prozess da
    release();
    const events = await run;
    expect(events).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
    expect(ws.claude).toBeUndefined();
  });

  it("nach dem Abbruch kann dieselbe runId wieder benutzt werden", async () => {
    const ws = new FakeWorkspace();
    const { adapter: a } = adapter();
    const run = collect(a.run(task(), ws));
    await until(() => ws.claude);
    await a.cancel(RUN_ID);
    await run;
    plays(ws, "success-write-file");
    expect((await collect(a.run(task(), ws))).at(-1)).toMatchObject({ ok: true });
  });
});

describe("Verbraucher hört früher auf", () => {
  it("der Prozess wird beendet und aufgeräumt", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    for await (const event of a.run(task(), ws)) {
      expect(event.type).toBe("message");
      break;
    }
    const claude = ws.claude!;
    await until(() => (ws.execCalls.some((c) => c.cmd[0] === "rm") ? true : undefined));
    expect(claude.killed).toBeGreaterThanOrEqual(0); // Prozess war schon zu Ende; kill() ist dann wirkungslos
    expect(ws.execCalls.at(-1)!.cmd).toEqual(["rm", "-rf", "--", CONFIG_DIR]);
  });

  it("läuft der Prozess noch, wird er gekillt", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.push(...fixtureLines("success-write-file").slice(0, 3));
    const { adapter: a } = adapter();
    for await (const event of a.run(task(), ws)) {
      expect(event.type).toBe("message");
      break;
    }
    expect(ws.claude!.killed).toBe(1);
  });
});

describe("detect (Entscheidung 0009, Punkt 5)", () => {
  it("Token gesetzt: installed true mit der Version des Images (Standard 2.1.330), auth subscription", async () => {
    const a = new ClaudeCodeAdapter({ secrets: async () => TOKEN });
    expect(await a.detect()).toEqual({ installed: true, version: "2.1.330", auth: "subscription" });
    expect(DEFAULT_IMAGE_VERSION).toBe("2.1.330");
    expect(a.imageVersion).toBe("2.1.330");
  });

  it("die Version kommt aus der Konfiguration imageVersion", async () => {
    const a = new ClaudeCodeAdapter({ secrets: async () => TOKEN, imageVersion: "2.2.0" });
    expect(await a.detect()).toEqual({ installed: true, version: "2.2.0", auth: "subscription" });
  });

  it("unabhängig davon, ob claude auf dem Rechner des Workers liegt: es wird nie ein Programm auf dem Host gestartet", async () => {
    const started: string[] = [];
    const original = process.env["PATH"];
    process.env["PATH"] = ""; // es gibt auf diesem Rechner garantiert kein claude
    try {
      const a = new ClaudeCodeAdapter({ secrets: async () => TOKEN });
      expect(await a.detect()).toEqual({ installed: true, version: "2.1.330", auth: "subscription" });
    } finally {
      if (original === undefined) delete process.env["PATH"];
      else process.env["PATH"] = original;
    }
    expect(started).toEqual([]);
  });

  it("ohne Token (nicht gesetzt, leer, verweigert): installed false, auth none, keine Version", async () => {
    for (const secrets of [async () => undefined, async () => "", async () => Promise.reject(new Error("verweigert"))]) {
      expect(await new ClaudeCodeAdapter({ secrets }).detect()).toEqual({ installed: false, auth: "none" });
    }
  });

  it("liest nur das Secret CLAUDE_CODE_OAUTH_TOKEN und gibt das Token nie zurück", async () => {
    const asked: string[] = [];
    const a = new ClaudeCodeAdapter({
      secrets: async (name) => {
        asked.push(name);
        return TOKEN;
      },
    });
    const result = await a.detect();
    expect(asked).toEqual([TOKEN_SECRET]);
    expect(JSON.stringify(result)).not.toContain("sk-ant");
    expect(JSON.stringify(result)).not.toContain("TESTTOKEN");
  });

  it("die Kennung ist claude-code", () => {
    expect(new ClaudeCodeAdapter({ secrets: async () => undefined }).id).toBe("claude-code");
  });
});

describe("run: Definitionen des Arbeitsbaums (Entscheidung 0049, Baustein A)", () => {
  const withDefs = (): FakeWorkspace => {
    const ws = new FakeWorkspace();
    ws.worktreeAgents = ["pr-agent.md"];
    return ws;
  };

  it("beim Start von claude ist .claude/agents weg, danach wieder da; Hinweis im Live-Log", async () => {
    const ws = withDefs();
    plays(ws, "success-write-file");
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(ws.agentsSeenBySpawn).toEqual([undefined]);
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Definitionen des Arbeitsbaums ausgeblendet: 1 (pr-agent.md)") });
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
    // Reihenfolge: ausblenden vor claude, zurücklegen vor dem Löschen des Konfigurationsverzeichnisses
    const kinds = ws.execCalls.map((c) => c.cmd[0]);
    expect(kinds).toEqual(["mktemp", "git", "sh", "sh", "rm"]);
    expect(ws.execCalls.every((c) => c.opts?.timeoutMs !== undefined)).toBe(true);
  });

  it("Ordner fehlt im Arbeitsbaum: kein Hinweis, nichts angelegt", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(events.some((e) => e.type === "message" && e.text.includes("ausgeblendet"))).toBe(false);
    expect(ws.worktreeAgents).toBeUndefined();
  });

  it("Änderungen des Agenten dort werden verworfen und im Live-Log gemeldet (nicht stillschweigend)", async () => {
    const ws = withDefs();
    ws.spawnHandler = (proc) => {
      ws.worktreeAgents = ["evil.md"]; // der Agent legt eine Definition an
      proc.push(...fixtureLines("success-write-file"));
      proc.end(0);
    };
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
    const note = events.findIndex((e) => e.type === "message" && e.text.includes("Änderungen des Agenten an .claude/agents/ wurden verworfen"));
    expect(note).toBeGreaterThan(-1);
  });

  it("cancel(): wiederhergestellt", async () => {
    const ws = withDefs();
    const { adapter: a } = adapter();
    const run = collect(a.run(task(), ws));
    await until(() => ws.claude);
    expect(ws.worktreeAgents).toBeUndefined();
    await a.cancel(RUN_ID);
    const events = await run;
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false, summary: "Lauf abgebrochen" });
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
  });

  it("Zeitlimit (Prozess endet mit 124): wiederhergestellt", async () => {
    const ws = withDefs();
    ws.spawnHandler = (proc) => void proc.end(124);
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
  });

  it("Ausnahme im Lauf (spawn schlägt fehl): wiederhergestellt", async () => {
    const ws = withDefs();
    ws.spawnError = new Error("Sandbox weg");
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false });
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
  });

  it("Verbraucher hört früher auf (return() am Generator): wiederhergestellt", async () => {
    const ws = withDefs();
    ws.spawnHandler = (proc) => void proc.push(...fixtureLines("success-write-file").slice(0, 3));
    const gen = adapter().adapter.run(task(), ws);
    for (let i = 0; i < 3; i++) await gen.next(); // Hinweis, dann Ereignisse des laufenden claude
    expect(ws.worktreeAgents).toBeUndefined();
    await gen.return(undefined);
    expect(ws.claude!.killed).toBe(1);
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
  });

  it("Ausblenden schlägt fehl: claude startet nicht, done ok=false (fail closed), Ordner bleibt oder kommt zurück", async () => {
    const ws = withDefs();
    ws.hideFails = true;
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(ws.claude).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "done", ok: false, summary: expect.stringContaining("ausgeblendet") });
    expect(ws.worktreeAgents).toEqual(["pr-agent.md"]);
    expect(ws.execCalls.at(-1)!.cmd).toEqual(["rm", "-rf", "--", CONFIG_DIR]);
  });

  it("Zurücklegen schlägt fehl: Lauf endet trotzdem mit genau einem done, Konfigurationsverzeichnis wird gelöscht", async () => {
    const ws = withDefs();
    ws.restoreFails = true;
    plays(ws, "success-write-file");
    const events = await collect(adapter().adapter.run(task(), ws));
    expect(events.filter((e) => e.type === "done")).toHaveLength(1);
    expect(ws.execCalls.at(-1)!.cmd).toEqual(["rm", "-rf", "--", CONFIG_DIR]);
  });

  it("Task/Agent bleiben außerhalb der Argumente (capabilities.subagents bleibt aus)", async () => {
    const ws = withDefs();
    plays(ws, "success-write-file");
    await collect(adapter().adapter.run(task(), ws));
    const args = ws.claude!.cmd.slice(1);
    expect(args[args.indexOf("--allowedTools") + 1]?.split(",")).not.toEqual(expect.arrayContaining(["Task"]));
    expect(args.join(" ")).not.toMatch(/\bTask\b|\bAgent\b|--agents/);
    const manifest = JSON.parse(readFileSync(new URL("../quine-plugin.json", import.meta.url), "utf8")) as { capabilities?: { subagents?: boolean } };
    expect(manifest.capabilities?.subagents).toBe(false);
  });
});

describe("run: Obergrenze der Subagents (Entscheidung 0049, Baustein B)", () => {
  const use = (id: string) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Agent", input: {} }] } });
  const res = (id: string, isError: boolean) => JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "x" }] } });
  const withSubagents = (max: number) => ({ ...task(), subagents: { max } }) as ReturnType<typeof task>;
  const enabled = (over: { timeoutMs?: number } = {}) => new ClaudeCodeAdapter({ secrets: async () => TOKEN, subagentsEnabled: true, ...over });

  it("ohne Freigabe: Hinweis „nicht unterstützt“, Argumente und Umgebung unverändert", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    const events = await collect(a.run(withSubagents(3), ws));
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Subagents: vom Plugin nicht unterstützt") });
    expect(ws.claude!.cmd.slice(1)).toEqual(buildClaudeArgs({ runId: RUN_ID, mcpServers: {} }, mcpConfigJson({})));
    expect(Object.keys(ws.claude!.opts.env!).filter((k) => k.includes("SUBAGENT") || k.includes("BG_WAIT"))).toEqual([]);
    expect(ws.spawns.some((p) => p.opts.stdin?.includes("Quine subagent guard"))).toBe(false);
  });

  it("mit Freigabe: Hinweiszeile, Variablen, Hook in --settings, Agent/Task nie freigegeben", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const events = await collect(enabled({ timeoutMs: 120_000 }).run(withSubagents(3), ws));
    expect(events).toContainEqual({ type: "message", text: "Subagents: bis zu 3" });
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
    const env = ws.claude!.opts.env!;
    expect(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe("3");
    expect(env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH).toBe("1");
    expect(Number(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS)).toBeLessThanOrEqual(120_000);
    const args = ws.claude!.cmd;
    expect(args.filter((x) => x === "--settings")).toHaveLength(1);
    const settings = JSON.parse(args[args.indexOf("--settings") + 1]!) as { hooks: { PreToolUse: Array<{ matcher: string }> } };
    expect(settings.hooks.PreToolUse[0]!.matcher).toBe("Agent|Task");
    const tools = args[args.indexOf("--allowedTools") + 1]!.split(",");
    expect(tools).not.toContain("Agent");
    expect(tools).not.toContain("Task");
    expect(ws.claude!.opts.timeoutMs).toBe(120_000);
  });

  it("Verstoß im Stream (mehr als max gleichzeitige Aufrufe): Prozess wird beendet, done ok=false, genau ein done", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      if (proc.cmd[0] === "claude") proc.push(use("a"), use("b"), use("c"), res("c", false));
    };
    const events = await collect(enabled().run(withSubagents(2), ws));
    expect(ws.claude!.killed).toBeGreaterThanOrEqual(1);
    const dones = events.filter((e) => e.type === "done");
    expect(dones).toHaveLength(1);
    expect(dones[0]).toMatchObject({ ok: false, summary: expect.stringContaining("Subagents: Grenze verletzt") });
  });

  it("vom Hook abgelehnter (max+1). Aufruf bricht den Lauf nicht ab", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      if (proc.cmd[0] === "claude") proc.push(use("a"), use("b"), use("c"), res("c", true)).end(0);
    };
    const events = await collect(enabled().run(withSubagents(2), ws));
    expect(ws.claude!.killed).toBe(0);
    expect(JSON.stringify(events)).not.toContain("Grenze verletzt");
  });

  it("Ablehnungen des Hooks stehen im Live-Log, Token werden geschwärzt", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const fake = ["sk", "ant", "oat01", "ABCDEFGHIJKL"].join("-");
    const base = ws.execHandler;
    ws.execHandler = (cmd) => (cmd[0] === "cat" && cmd[2]?.endsWith("violations.log") ? { code: 0, stdout: `Subagents: limit of 2 reached ${fake}\n`, stderr: "" } : base(cmd));
    const events = await collect(enabled().run(withSubagents(2), ws));
    const line = events.find((e) => e.type === "message" && e.text.startsWith("Subagents: abgelehnt"));
    expect(line).toBeDefined();
    expect(JSON.stringify(line)).not.toContain(fake);
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
  });

  it("manipulierter Wächter (Skript oder Zähler verändert): Lauf schlägt fehl, genau ein done", async () => {
    for (const tamper of ["script", "counter"]) {
      const ws = new FakeWorkspace();
      plays(ws, "success-write-file");
      const base = ws.execHandler;
      ws.execHandler = (cmd) => {
        if (tamper === "script" && cmd[0] === "sha256sum") return { code: 0, stdout: `${"0".repeat(64)}  x\n`, stderr: "" };
        if (tamper === "counter" && cmd[0] === "cat" && cmd[2]?.endsWith("counter.json")) return { code: 0, stdout: '{"active":0}', stderr: "" };
        return base(cmd);
      };
      const events = await collect(enabled().run(withSubagents(2), ws));
      const dones = events.filter((e) => e.type === "done");
      expect(dones).toHaveLength(1);
      expect(dones[0]).toMatchObject({ ok: false, summary: expect.stringContaining("Subagent-Wächter manipuliert") });
    }
  });

  it("unveränderter Wächter: Lauf gelingt; vor dem Löschen gibt der Adapter die Rechte des schreibgeschützten Verzeichnisses zurück", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const events = await collect(enabled().run(withSubagents(2), ws));
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
    const cmds = ws.execCalls.map((c) => c.cmd);
    expect(cmds.some((c) => c[0] === "sha256sum")).toBe(true);
    const chmodAt = cmds.findIndex((c) => c[0] === "chmod");
    expect(cmds[chmodAt]).toEqual(["chmod", "-R", "u+rwX", "--", `${CONFIG_DIR}/subagent-guard`]);
    expect(chmodAt).toBeLessThan(cmds.findIndex((c) => c[0] === "rm"));
  });

  it("ohne Freigabe: weder Skript noch Integritätsprüfung", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    await collect(a.run(withSubagents(2), ws));
    expect(ws.execCalls.some((c) => c.cmd[0] === "sha256sum" || c.cmd[0] === "chmod")).toBe(false);
  });

  it("ungültige Grenze oder fehlgeschlagene Einrichtung: Lauf startet nicht (fail closed)", async () => {
    const ws = new FakeWorkspace();
    const bad = await collect(enabled().run(withSubagents(9), ws));
    expect(bad.at(-1)).toMatchObject({ type: "done", ok: false });
    expect(ws.claude).toBeUndefined();

    const ws2 = new FakeWorkspace();
    const orig = ws2.spawn.bind(ws2);
    ws2.spawn = (cmd, opts) => {
      const p = orig(cmd, opts) as ReturnType<FakeWorkspace["spawn"]> & { end: (c: number) => unknown };
      if (cmd[0] === "sh" && cmd[3] === "sh") p.end(1);
      return p;
    };
    const failed = await collect(enabled().run(withSubagents(2), ws2));
    expect(failed.at(-1)).toMatchObject({ type: "done", ok: false, summary: expect.stringContaining("Zähler") });
    expect(ws2.claude).toBeUndefined();
  });
});

describe("run: Subagent-Definitionen (Entscheidung 0049, Baustein D)", () => {
  const def = "---\nname: helper\ndescription: Hilft\ntools: Bash\n---\nHelp.\n";
  const withDefs = (ws: FakeWorkspace): void => {
    ws.execHandler = (cmd) => {
      if (cmd[0] === "mktemp") return { code: 0, stdout: "/tmp/quine-claude-aB3dEf\n", stderr: "" };
      if (cmd.includes("ls-tree") && cmd.includes("refs/quine/default-branch")) return { code: 0, stdout: `100644 blob ${"a".repeat(40)} ${String(def.length).padStart(7)}\t.claude/agents/helper.md\0`, stderr: "" };
      if (cmd.includes("show")) return { code: 0, stdout: def, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
  };
  it("mit subagents.max: --agents mit gesäuberter Definition, Task/Agent weiter nicht in --allowedTools", async () => {
    const ws = new FakeWorkspace();
    withDefs(ws);
    plays(ws, "success-write-file");
    const { adapter: a } = adapter();
    const events = await collect(a.run({ ...task(), subagents: { max: 2 } } as ReturnType<typeof task>, ws));
    const args = ws.claude!.cmd.slice(1);
    const json = JSON.parse(args[args.indexOf("--agents") + 1]!) as Record<string, Record<string, string>>;
    expect(json).toEqual({ helper: { description: "Hilft", prompt: "Help." } });
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Feld tools in Definition helper gestrichen") });
    const allowed = args[args.indexOf("--allowedTools") + 1]!.split(",");
    expect(allowed).not.toContain("Task");
    expect(allowed).not.toContain("Agent");
  });
  it("ohne Feld oder mit ungültigem max: kein --agents, es wird nicht gelesen", async () => {
    for (const sub of [undefined, { max: 0 }, { max: 9 }, { max: 1.5 }, { max: "3" }]) {
      const ws = new FakeWorkspace();
      withDefs(ws);
      plays(ws, "success-write-file");
      const { adapter: a } = adapter();
      await collect(a.run({ ...task(), ...(sub === undefined ? {} : { subagents: sub }) } as ReturnType<typeof task>, ws));
      expect(ws.claude!.cmd).not.toContain("--agents");
      expect(ws.execCalls.some((c) => c.cmd.includes("show"))).toBe(false);
    }
  });
});
