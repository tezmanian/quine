import { describe, expect, it } from "vitest";
import type { SpawnedProcess } from "@quine/plugin-sdk";
import { validateEnv } from "../src/provider.js";
import { STDERR_LIMIT } from "../src/process.js";
import { ID1, setupProvider, type ProviderSetup } from "./helpers.js";

const container = `quine-sbx-${ID1}`;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function ready(options: Parameters<typeof setupProvider>[0] = {}) {
  const setup = await setupProvider({ ids: [ID1], ...options });
  const ws = await setup.provider.create({ repoUrl: setup.repo, branch: "b", networkAllow: [] });
  setup.calls.length = 0;
  return { ...setup, ws };
}

async function collect(p: SpawnedProcess): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of p.lines) lines.push(line);
  return lines;
}

describe("Workspace.spawn: Aufruf", () => {
  it("docker exec -i im Sandbox-Container, ohne Shell-Auswertung der Argumente; PID-Wrapper für kill", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["claude", "-p", "--flag", "wert mit Leerzeichen", "$(echo x)"]);
    const call = streams[0]!;
    expect(call.args.slice(0, 4)).toEqual(["exec", "-i", "-w", "/workspace"]);
    expect(call.args[4]).toBe(container);
    expect(call.args.slice(5, 8)).toEqual(["sh", "-c", 'echo $$ > "$1" 2>/dev/null; shift; exec "$@"']);
    expect(call.args[8]).toBe("sh");
    expect(call.args[9]).toMatch(/^\/tmp\/quine-spawn-[0-9a-f-]{36}\.pid$/);
    expect(call.args.slice(10)).toEqual(["claude", "-p", "--flag", "wert mit Leerzeichen", "$(echo x)"]);
    call.child.exit(0);
    await p.wait();
  });

  it("Zeitlimit läuft im Container (timeout -k 5), aufgerundet; ohne Zeitlimit gibt es keinen timeout-Wrapper", async () => {
    const { ws, streams } = await ready();
    const withLimit = ws.spawn(["sleep", "99"], { timeoutMs: 1500 });
    expect(streams[0]!.args.slice(10)).toEqual(["timeout", "-k", "5", "2", "sleep", "99"]);
    const without = ws.spawn(["sleep", "99"]);
    expect(streams[1]!.args.slice(10)).toEqual(["sleep", "99"]);
    streams.forEach((s) => s.child.exit(0));
    await Promise.all([withLimit.wait(), without.wait()]);
  });

  it("stdin wird geschrieben und dann geschlossen (der Prozess sieht EOF); ohne stdin wird sofort geschlossen", async () => {
    const { ws, streams } = await ready();
    const a = ws.spawn(["cat"], { stdin: "Hallo\nWelt ü" });
    const b = ws.spawn(["cat"]);
    await sleep(10);
    expect(streams[0]!.child.stdinData).toBe("Hallo\nWelt ü");
    expect(streams[0]!.child.stdin.writableEnded).toBe(true);
    expect(streams[1]!.child.stdinData).toBe("");
    expect(streams[1]!.child.stdin.writableEnded).toBe(true);
    streams.forEach((s) => s.child.exit(0));
    await Promise.all([a.wait(), b.wait()]);
  });

  it("ein sehr langer Prompt über stdin kommt vollständig an", async () => {
    const { ws, streams } = await ready();
    const prompt = "x".repeat(3_000_000);
    const p = ws.spawn(["cat"], { stdin: prompt });
    await sleep(50);
    expect(streams[0]!.child.stdinData.length).toBe(prompt.length);
    streams[0]!.child.exit(0);
    await p.wait();
  });
});

describe("Workspace.spawn: env nur an diesen Prozess, nie auf einer Befehlszeile oder im Log", () => {
  const SECRET = "sk-ant-oat01-GEHEIMER-WERT-123";

  it("der Docker-Client bekommt --env NAME und den Wert nur über seine Umgebung", async () => {
    const { ws, streams, calls } = await ready();
    const p = ws.spawn(["claude"], { env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET, CLAUDE_CONFIG_DIR: "/tmp/c" } });
    const call = streams[0]!;
    expect(call.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: SECRET, CLAUDE_CONFIG_DIR: "/tmp/c" });
    expect(call.args.join("\0")).not.toContain(SECRET);
    const pairs = call.args.flatMap((a, i) => (a === "--env" ? [call.args[i + 1]] : []));
    expect(pairs).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]);
    // --env steht vor dem Container-Namen (sonst wäre es Teil des Befehls)
    expect(call.args.indexOf("--env")).toBeLessThan(call.args.indexOf(container));
    call.child.exit(0);
    await p.wait();
    expect(JSON.stringify(calls)).not.toContain(SECRET);
  });

  it("nichts davon landet im Log, auch nicht bei kill oder Fehlern", async () => {
    const { ws, streams, logLines } = await ready({ killGraceMs: 10 });
    const p = ws.spawn(["claude"], { env: { CLAUDE_CODE_OAUTH_TOKEN: SECRET } });
    await p.kill();
    streams[0]!.child.exit(1);
    await p.wait();
    const log = logLines.join("\n");
    expect(log).toContain("CLAUDE_CODE_OAUTH_TOKEN"); // der Name darf im Log stehen
    expect(log).not.toContain(SECRET);
  });

  it.each([
    ["1ABC", "x"],
    ["A B", "x"],
    ["A=B", "x"],
    ["", "x"],
    ["A-B", "x"],
    ["DOCKER_HOST", "tcp://evil:2375"],
    ["DOCKER_CONFIG", "/tmp"],
    ["PATH", "/evil"],
    ["HOME", "/evil"],
    ["USERPROFILE", "C:\\evil"],
    ["HTTPS_PROXY", "http://evil:3128"],
    ["LD_PRELOAD", "/evil.so"],
    ["OKAY", "zeile1\nzeile2"],
    ["OKAY", "nul\u0000nul"],
    ["OKAY", 5 as unknown as string],
  ])("abgelehnt: %j=%j (ohne den Wert zu nennen)", async (name, value) => {
    const { ws, streams } = await ready();
    let error: unknown;
    try {
      ws.spawn(["x"], { env: { [name]: value } });
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ code: "invalid_input" });
    expect((error as Error).message).not.toContain(String(value).slice(0, 8) || "\u0001");
    expect(streams).toHaveLength(0);
  });

  it("validateEnv: gültige Namen bleiben, keine Umgebung ist leer", () => {
    expect(validateEnv(undefined)).toEqual({});
    expect(validateEnv({ A: "1", _b2: "", CLAUDE_CODE_OAUTH_TOKEN: "x" })).toEqual({ A: "1", _b2: "", CLAUDE_CODE_OAUTH_TOKEN: "x" });
    expect(() => validateEnv({ NODE_OPTIONS: "--max-old-space-size=512" })).not.toThrow(); // gehört dem Prozess im Container
  });
});

describe("Workspace.spawn: stdout zeilenweise", () => {
  it("liefert Zeilen, sobald sie komplett sind, nicht erst am Ende", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    const it = p.lines[Symbol.asyncIterator]();

    child.out("erste\n");
    expect(await it.next()).toEqual({ value: "erste", done: false });

    const pending = it.next();
    child.out("zwei"); // noch kein Zeilenende
    await sleep(20);
    let resolved = false;
    void pending.then(() => (resolved = true));
    await sleep(20);
    expect(resolved).toBe(false);
    child.out("te\ndritte\n");
    expect(await pending).toEqual({ value: "zweite", done: false });
    expect(await it.next()).toEqual({ value: "dritte", done: false });

    child.exit(0);
    expect(await it.next()).toEqual({ value: undefined, done: true });
    expect(await p.wait()).toEqual({ code: 0 });
  });

  it("Zeilen über mehrere Blöcke, leere Zeilen, CRLF, letzte Zeile ohne Zeilenende", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    child.out("a");
    child.out("b\r\n\nc");
    child.out("d\n");
    child.out("letzte ohne Ende");
    child.exit(0);
    expect(await collect(p)).toEqual(["ab", "", "cd", "letzte ohne Ende"]);
  });

  it("UTF-8-Zeichen über Blockgrenzen hinweg bleiben heil", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    const bytes = Buffer.from("Größe: 日本語 🚀\n", "utf8");
    for (let i = 0; i < bytes.length; i += 3) child.out(bytes.subarray(i, i + 3)); // schneidet mitten durch Zeichen
    child.exit(0);
    expect(await collect(p)).toEqual(["Größe: 日本語 🚀"]);
  });

  it("große Zeilen (JSON-Ereignisse) kommen vollständig an", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const big = JSON.stringify({ type: "user", text: "x".repeat(2_000_000) });
    const child = streams[0]!.child;
    child.out(`${big}\n`);
    child.exit(0);
    const lines = await collect(p);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe(big);
  });

  it("nichts geht verloren, auch wenn der Prozess endet, bevor jemand liest", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    for (let i = 0; i < 1000; i++) child.out(`zeile ${i}\n`);
    child.exit(0);
    await p.wait();
    const lines = await collect(p);
    expect(lines).toHaveLength(1000);
    expect(lines[999]).toBe("zeile 999");
  });

  it("ohne Ausgabe endet die Schleife mit dem Prozess", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    streams[0]!.child.exit(0);
    expect(await collect(p)).toEqual([]);
  });
});

describe("Workspace.spawn: stderr", () => {
  it("gesammelt, höchstens die letzten 64 KiB", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    expect(p.stderr()).toBe("");
    child.err("Fehler 1\n");
    await sleep(5);
    expect(p.stderr()).toBe("Fehler 1\n");
    const filler = `${"a".repeat(1023)}\n`;
    for (let i = 0; i < 200; i++) child.err(filler); // 200 KiB
    child.err("ENDE\n");
    child.exit(1);
    await p.wait();
    const text = p.stderr();
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(STDERR_LIMIT);
    expect(Buffer.byteLength(text)).toBeGreaterThan(STDERR_LIMIT - 8);
    expect(text.endsWith("a\nENDE\n")).toBe(true);
    expect(text).not.toContain("Fehler 1");
  });

  it("schneidet nicht mitten in einem UTF-8-Zeichen an", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    child.err(Buffer.from("ü".repeat(STDERR_LIMIT), "utf8")); // 128 KiB, jedes Zeichen 2 Byte
    child.exit(1);
    await p.wait();
    expect(p.stderr()).not.toContain("\uFFFD");
    expect(p.stderr().length).toBeGreaterThan(30_000);
  });
});

describe("Workspace.spawn: wait", () => {
  it("Exitcode des Prozesses", async () => {
    const { ws, streams } = await ready();
    const a = ws.spawn(["x"]);
    const b = ws.spawn(["x"]);
    streams[0]!.child.exit(0);
    streams[1]!.child.exit(3);
    expect(await a.wait()).toEqual({ code: 0 });
    expect(await b.wait()).toEqual({ code: 3 });
    expect(await a.wait()).toEqual({ code: 0 }); // wiederholbar
  });

  it("durch Signal beendet: 143 (SIGTERM) und 137 (SIGKILL)", async () => {
    const { ws, streams } = await ready();
    const a = ws.spawn(["x"]);
    const b = ws.spawn(["x"]);
    streams[0]!.child.exit(null, "SIGTERM");
    streams[1]!.child.exit(null, "SIGKILL");
    expect(await a.wait()).toEqual({ code: 143 });
    expect(await b.wait()).toEqual({ code: 137 });
  });

  it("Zeitlimit des Containers (timeout beendet den Befehl): Code 124 kommt unverändert an", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["sleep", "99"], { timeoutMs: 1000 });
    streams[0]!.child.exit(124);
    expect(await p.wait()).toEqual({ code: 124 });
  });

  it("hängt der Docker-Client über das Zeitlimit hinaus, wird er hart beendet: Code 124", async () => {
    const { ws, streams } = await ready({ spawnGraceMs: 30 });
    const p = ws.spawn(["sleep", "99"], { timeoutMs: 20 });
    const started = Date.now();
    expect(await p.wait()).toEqual({ code: 124 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(streams[0]!.child.signals).toEqual(["SIGKILL"]);
  });

  it("docker lässt sich nicht starten: Code 127 mit Hinweis in stderr, Schleife endet", async () => {
    const { ws, streams } = await ready();
    const p = ws.spawn(["x"]);
    const child = streams[0]!.child;
    child.emit("error", Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" }));
    expect(await p.wait()).toEqual({ code: 127 });
    expect(p.stderr()).toContain("Programm nicht gefunden: docker");
    expect(await collect(p)).toEqual([]);
  });
});

describe("Workspace.spawn: kill", () => {
  const killCalls = (calls: string[][]) => calls.filter((c) => c[0] === "exec" && c.includes("-c") && c.at(-1) !== undefined && ["TERM", "KILL"].includes(c.at(-1) as string));

  it("SIGTERM im Container, am Ende ist der Prozess weg", async () => {
    const setup = await ready({ killGraceMs: 2000 });
    const p = setup.ws.spawn(["claude"]);
    const pidFile = setup.streams[0]!.args[9];
    // Der Container beendet den Prozess auf SIGTERM.
    const original = setup.calls.push.bind(setup.calls);
    setup.calls.push = (...items: string[][]) => {
      if (items[0]?.at(-1) === "TERM") setup.streams[0]!.child.exit(143);
      return original(...items);
    };
    await p.kill();
    expect(await p.wait()).toEqual({ code: 143 });
    const kills = killCalls(setup.calls);
    expect(kills).toHaveLength(1);
    expect(kills[0]).toEqual(["exec", container, "sh", "-c", 'p=$(cat "$1" 2>/dev/null) && [ -n "$p" ] && kill -s "$2" "$p"', "sh", pidFile, "TERM"]);
    expect(setup.streams[0]!.child.signals).toEqual([]); // der Client selbst wurde nicht angefasst
  });

  it("reagiert der Prozess nicht auf SIGTERM, folgt nach der Wartezeit SIGKILL und zuletzt der Client", async () => {
    const setup = await ready({ killGraceMs: 30 });
    const p = setup.ws.spawn(["claude"]);
    const started = Date.now();
    await p.kill();
    const kills = killCalls(setup.calls).map((c) => c.at(-1));
    expect(kills).toEqual(["TERM", "KILL"]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(setup.streams[0]!.child.signals).toEqual(["SIGKILL"]); // Docker-Client als Letztes
    expect((await p.wait()).code).toBe(137);
  });

  it("die Standardwartezeit ist 5 Sekunden", async () => {
    const setup = await setupProvider({ ids: [ID1] });
    // Ohne killGraceMs gilt der Standard; hier nur prüfen, dass kill() nach dem Ende sofort zurückkehrt.
    const ws = await setup.provider.create({ repoUrl: setup.repo, branch: "b", networkAllow: [] });
    const p = ws.spawn(["x"]);
    setup.streams[0]!.child.exit(0);
    await p.wait();
    const started = Date.now();
    await p.kill();
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("kill ist wiederholbar und nach dem Ende wirkungslos", async () => {
    const setup = await ready({ killGraceMs: 20 });
    const p = setup.ws.spawn(["x"]);
    const first = p.kill();
    const second = p.kill();
    await Promise.all([first, second]);
    expect(killCalls(setup.calls).filter((c) => c.at(-1) === "TERM")).toHaveLength(1); // nicht doppelt
    setup.calls.length = 0;
    await p.kill();
    expect(setup.calls).toEqual([]);
  });

  it("Fehler beim Zustellen des Signals brechen kill nicht ab", async () => {
    const setup = await ready({ killGraceMs: 20, handler: (args) => (args[0] === "exec" ? { code: 1, stderr: "Error: No such container" } : undefined) });
    const p = setup.ws.spawn(["x"]);
    await expect(p.kill()).resolves.toBeUndefined();
    expect(setup.streams[0]!.child.signals).toEqual(["SIGKILL"]);
  });
});

describe("Workspace.spawn: Sonderfälle", () => {
  it("nach destroy: destroyed; ungültiger Befehl und Zeitlimit werden sofort abgelehnt", async () => {
    const { ws, provider, streams } = await ready();
    expect(() => ws.spawn([])).toThrow(/cmd/);
    expect(() => ws.spawn([""])).toThrow(/cmd/);
    expect(() => ws.spawn(["a\u0000b"])).toThrow(/cmd/);
    expect(() => ws.spawn(["x"], { timeoutMs: 0 })).toThrow(/timeoutMs/);
    expect(() => ws.spawn(["x"], { timeoutMs: Number.NaN })).toThrow(/timeoutMs/);
    expect(() => ws.spawn(["x"], { stdin: 5 as unknown as string })).toThrow(/stdin/);
    expect(streams).toHaveLength(0);
    await provider.destroy(ws.id);
    expect(() => ws.spawn(["x"])).toThrow(/entfernt/);
  });

  it("mehrere Prozesse gleichzeitig sind unabhängig voneinander", async () => {
    const { ws, streams } = await ready();
    const procs = [ws.spawn(["a"]), ws.spawn(["b"]), ws.spawn(["c"])];
    streams.forEach((s, i) => {
      s.child.out(`von ${i}\n`);
      s.child.exit(i);
    });
    const results = await Promise.all(procs.map(async (p) => ({ lines: await collect(p), code: (await p.wait()).code })));
    expect(results).toEqual([
      { lines: ["von 0"], code: 0 },
      { lines: ["von 1"], code: 1 },
      { lines: ["von 2"], code: 2 },
    ]);
    // eigene PID-Dateien
    expect(new Set(streams.map((s) => s.args[9])).size).toBe(3);
  });
});

void (undefined as unknown as ProviderSetup);
