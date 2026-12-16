import { describe, expect, it } from "vitest";
import type { AgentEvent } from "@quine/plugin-sdk";
import { API_KEY_SECRET, DEFAULT_IMAGE_VERSION, DEFAULT_TIMEOUT_MS, GeminiAdapter, OAUTH_SECRET, scrub } from "../src/adapter.js";
import { FakeWorkspace, collect, fixtureLines, task, until } from "./helpers.js";

// Beispielwerte nur zur Laufzeit zusammengesetzt (keine Token-Muster im Quelltext)
const ACCESS = ["ya", "29.", "nicht-echtes-access-token-1234567890"].join("");
const REFRESH = ["1", "//", "nicht-echtes-refresh-token-1234567890"].join("");
const CREDS = JSON.stringify({ access_token: ACCESS, refresh_token: REFRESH, token_type: "Bearer", expiry_date: 1799999999999 });
const KEY = ["AI", "za", "nicht-echter-schluessel-0123456789"].join("");
const HOME = "/tmp/quine-gemini-aB3dEf";

type Secrets = Record<string, string | undefined>;
function make(secrets: Secrets = { [OAUTH_SECRET]: CREDS }, timeoutMs?: number) {
  return new GeminiAdapter({ secrets: async (n) => secrets[n], ...(timeoutMs === undefined ? {} : { timeoutMs }) });
}
function plays(ws: FakeWorkspace, fixture: string, code = 0): void {
  ws.spawnHandler = (proc) => {
    proc.push(...fixtureLines(fixture));
    proc.end(code);
  };
}
const done = (events: AgentEvent[]) => events.filter((e) => e.type === "done");
const writers = (ws: FakeWorkspace) => ws.spawns.filter((p) => p.cmd[0] === "sh");

describe("detect", () => {
  it("Konto vor API-Schlüssel, sonst nicht installiert", async () => {
    expect(await make().detect()).toEqual({ installed: true, version: DEFAULT_IMAGE_VERSION, auth: "subscription" });
    expect(await make({ [OAUTH_SECRET]: CREDS, [API_KEY_SECRET]: KEY }).detect()).toMatchObject({ auth: "subscription" });
    expect(await make({ [API_KEY_SECRET]: KEY }).detect()).toEqual({ installed: true, version: DEFAULT_IMAGE_VERSION, auth: "apikey" });
    expect(await make({}).detect()).toEqual({ installed: false, auth: "none" });
    expect(await make({ [OAUTH_SECRET]: "", [API_KEY_SECRET]: "" }).detect()).toEqual({ installed: false, auth: "none" });
  });
});

describe("run", () => {
  it("Konto-Anmeldung: nur als Datei im tmp-Home, nie in Befehlszeile oder Umgebung, danach gelöscht", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success");
    const events = await collect(make().run(task({ model: "gemini-2.5-pro" }), ws));
    expect(events.at(-1)).toEqual({ type: "done", ok: true, summary: "README-test.md ist angelegt." });
    expect(done(events)).toHaveLength(1);

    const creds = writers(ws).find((p) => p.cmd.join(" ").includes(`${HOME}/.gemini/oauth_creds.json`))!;
    expect(creds.opts.stdin).toBe(CREDS);
    const settings = writers(ws).find((p) => p.cmd.join(" ").includes("settings.json"))!;
    expect(JSON.parse(settings.opts.stdin!)).toMatchObject({ security: { auth: { selectedType: "oauth-personal" } } });
    const gemini = ws.gemini!;
    expect(gemini.cmd.slice(0, 4)).toEqual(["gemini", "--output-format", "stream-json", "--yolo"]);
    expect(gemini.cmd).toContain("gemini-2.5-pro");
    expect(gemini.opts.stdin).toBe(task().prompt);
    expect(gemini.opts.env).toEqual({ HOME, GEMINI_CLI_HOME: HOME, NO_COLOR: "1", CI: "1" });
    expect(gemini.opts.timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    for (const p of ws.spawns) {
      const visible = [...p.cmd, JSON.stringify(p.opts.env ?? {})].join(" ");
      expect(visible).not.toContain(ACCESS);
      expect(visible).not.toContain(REFRESH);
    }
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
    expect(ws.execCalls[0]?.cmd[0]).toBe("mktemp");
  });

  it("API-Schlüssel: nur als Umgebungsvariable, nie in Befehlszeile oder Dateien", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success");
    const events = await collect(make({ [API_KEY_SECRET]: KEY }).run(task(), ws));
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
    expect(ws.gemini!.opts.env).toEqual({ HOME, GEMINI_CLI_HOME: HOME, NO_COLOR: "1", CI: "1", GEMINI_API_KEY: KEY });
    expect(ws.gemini!.cmd.join(" ")).not.toContain(KEY);
    for (const w of writers(ws)) {
      expect(w.cmd.join(" ")).not.toContain("oauth_creds");
      expect(w.opts.stdin).not.toContain(KEY);
    }
    expect(JSON.parse(writers(ws)[0]!.opts.stdin!)).toMatchObject({ security: { auth: { selectedType: "gemini-api-key" } } });
  });

  it("Konto hat Vorrang: der API-Schlüssel kommt dann nicht in die Umgebung", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success");
    await collect(make({ [OAUTH_SECRET]: CREDS, [API_KEY_SECRET]: KEY }).run(task(), ws));
    expect(ws.gemini!.opts.env).not.toHaveProperty("GEMINI_API_KEY");
  });

  it("MCP-Konfiguration geht über stdin in settings.json, nicht auf die Befehlszeile", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success");
    const events = await collect(make().run(task({ mcpServers: { a: { command: "node", env: { T: "geheim-wert-1" } }, h: { kind: "http", url: "https://x.example" } } }), ws));
    const settings = writers(ws).find((p) => p.cmd.join(" ").includes("settings.json"))!;
    expect(settings.opts.stdin).toContain("geheim-wert-1");
    expect(ws.gemini!.cmd.join(" ")).not.toContain("geheim-wert-1");
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("MCP h: nicht übergeben") });
  });

  it("Secret fehlt, Konto kein JSON oder Prompt leer: done ok=false ohne Prozess", async () => {
    for (const [a, t] of [
      [make({}), task()],
      [make({ [OAUTH_SECRET]: "kein json" }), task()],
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
    await until(() => ws.gemini);
    const events = await collect(a.run(task(), new FakeWorkspace()));
    expect(events).toEqual([{ type: "done", ok: false, summary: expect.stringContaining("läuft bereits") }]);
    await a.cancel(task().runId);
    await p1;
    await collect(first);
  });

  it("Zeitlimit (124): genau ein done ok=false, Zeitlimit an die Sandbox weitergegeben", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => proc.end(124);
    const events = await collect(make(undefined, 60_000).run(task(), ws));
    expect(ws.gemini!.opts.timeoutMs).toBe(60_000);
    expect(done(events)).toEqual([{ type: "done", ok: false, summary: "Zeitlimit erreicht, gemini wurde beendet" }]);
  });

  it("Fehler beim Start: done ok=false, Home wird gelöscht", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = () => undefined;
    const real = ws.spawn.bind(ws);
    ws.spawn = (cmd, opts) => {
      if (cmd[0] === "gemini") throw new Error("spawn kaputt");
      return real(cmd, opts);
    };
    const events = await collect(make().run(task(), ws));
    expect(events).toEqual([{ type: "done", ok: false, summary: expect.stringContaining("spawn kaputt") }]);
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
  });

  it("Ergebnis mit Fehler im Stream: done ok=false", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "result-error", 1);
    const events = await collect(make().run(task(), ws));
    expect(done(events)).toEqual([{ type: "done", ok: false, summary: "Please set an Auth method" }]);
  });

  it("cancel beendet den Prozess über kill(): done ok=false, Aufräumen", async () => {
    const ws = new FakeWorkspace();
    const a = make();
    const events: AgentEvent[] = [];
    const running = (async () => {
      for await (const e of a.run(task(), ws)) events.push(e);
    })();
    const proc = await until(() => ws.gemini);
    await a.cancel(task().runId);
    await running;
    expect(proc.killed).toBeGreaterThan(0);
    expect(events).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
  });

  it("scrub: Anmeldedaten, Schlüssel und Token-Muster verschwinden aus allen Texten nach außen", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      proc.push(JSON.stringify({ type: "message", role: "assistant", content: `Token ${REFRESH} und ${ACCESS} und ${KEY}` }));
      proc.push(JSON.stringify({ type: "result", status: "error", error: { message: `abgelehnt: ${REFRESH}` } }));
      proc.stderrAdd(`geheim ${ACCESS}`);
      proc.end(1);
    };
    const events = await collect(make({ [OAUTH_SECRET]: CREDS, [API_KEY_SECRET]: KEY }).run(task(), ws));
    const text = JSON.stringify(events);
    for (const secret of [REFRESH, ACCESS, KEY]) expect(text).not.toContain(secret);
    expect(text).toContain("***");
    expect(scrub(`x ${KEY} y`, [undefined])).toBe("x *** y");
  });

  it("scrub bei API-Schlüssel: der Schlüssel in der Fehlermeldung wird geschwärzt", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => {
      proc.push(JSON.stringify({ type: "error", message: `API key ${KEY} invalid` }));
      proc.end(1);
    };
    const events = await collect(make({ [API_KEY_SECRET]: KEY }).run(task(), ws));
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  it("Skills, Subagents und effort: Hinweis, keine Wirkung", async () => {
    const ws = new FakeWorkspace();
    plays(ws, "success");
    const events = await collect(make().run({ ...task({ skills: { mode: "all" }, effort: "low" }), subagents: { max: 3 } } as ReturnType<typeof task>, ws));
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Skills: vom Plugin nicht unterstützt") });
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("Subagents: vom Plugin nicht unterstützt") });
    expect(events).toContainEqual({ type: "message", text: expect.stringContaining("effort: vom Plugin nicht unterstützt") });
    expect(ws.gemini!.cmd.join(" ")).not.toContain("effort");
  });
});
