import { describe, expect, it } from "vitest";
import type { AgentTask } from "@quine/plugin-sdk";
import { AUTH_SECRET, CodexAdapter } from "../src/adapter.js";
import { FakeWorkspace, collect, fixtureLines, task } from "./helpers.js";

// Beispielwerte nur zur Laufzeit zusammengesetzt (keine Token-Muster im Quelltext)
const part = (...p: string[]): string => p.join("");
const authOf = (tag: string): string => JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: part("tok", "-acc-", tag, "-0123456789abcdef"), refresh_token: part("tok", "-ref-", tag, "-0123456789abcdef") }, last_refresh: "2026-12-12T00:00:00Z" });
const VAULT = authOf("vault");
const ENV = authOf("env");
const ROTATED = authOf("neu");
const HOME = "/tmp/quine-codex-aB3dEf";

type Creds = { values: Record<string, string>; refreshed: (name: string, value: string) => void };
const withCreds = (values: Record<string, string>, refreshed: Creds["refreshed"] = () => undefined): AgentTask => ({ ...task(), credentials: { values, refreshed } }) as AgentTask;

function plays(ws: FakeWorkspace, opts: { onAuthRead?: string; tmpfs?: string } = {}): void {
  ws.spawnHandler = (proc) => {
    if (proc.cmd[0] === "codex") {
      proc.push(...fixtureLines("success-command-file"));
      proc.end(0);
    }
  };
  const base = ws.execHandler;
  ws.execHandler = (cmd) => {
    if (cmd[0] === "stat") return { code: 0, stdout: `${opts.tmpfs ?? "tmpfs"}\n`, stderr: "" };
    if (cmd[0] === "cat") return opts.onAuthRead === undefined ? { code: 1, stdout: "", stderr: "" } : { code: 0, stdout: opts.onAuthRead, stderr: "" };
    return base(cmd);
  };
}
const make = () => new CodexAdapter({ secrets: async () => ENV });

describe("Zugangsdaten aus dem Tresor (Entscheidung 0048)", () => {
  it("nimmt den Wert aus task.credentials vor der Umgebung, schreibt ihn nur ins tmpfs-Home und räumt auf", async () => {
    const ws = new FakeWorkspace();
    plays(ws);
    const events = await collect(make().run(withCreds({ [AUTH_SECRET]: VAULT }), ws));
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });
    const writer = ws.spawns.find((p) => p.cmd[0] === "sh")!;
    expect(writer.cmd.join(" ")).toContain(`${HOME}/auth.json`);
    expect(writer.opts.stdin).toBe(VAULT);
    expect(writer.opts.stdin).not.toBe(ENV);
    for (const p of ws.spawns) expect([...p.cmd, JSON.stringify(p.opts.env ?? {})].join(" ")).not.toContain(JSON.parse(VAULT).tokens.refresh_token);
    expect(JSON.stringify(ws.execCalls)).not.toContain(JSON.parse(VAULT).tokens.refresh_token);
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
  });

  it("ruft refreshed nur bei geänderter auth.json auf (auch bei anderer Formatierung nicht)", async () => {
    const calls: [string, string][] = [];
    const ws = new FakeWorkspace();
    plays(ws, { onAuthRead: JSON.stringify(JSON.parse(VAULT), null, 2) });
    await collect(make().run(withCreds({ [AUTH_SECRET]: VAULT }, (n, v) => calls.push([n, v])), ws));
    expect(calls).toEqual([]);

    const ws2 = new FakeWorkspace();
    plays(ws2, { onAuthRead: JSON.stringify(JSON.parse(ROTATED), null, 2) });
    await collect(make().run(withCreds({ [AUTH_SECRET]: VAULT }, (n, v) => calls.push([n, v])), ws2));
    expect(calls).toEqual([[AUTH_SECRET, ROTATED]]);
    // gelesen wird vor dem Löschen
    const cmds = ws2.execCalls.map((c) => c.cmd[0]);
    expect(cmds.indexOf("cat")).toBeLessThan(cmds.lastIndexOf("rm"));
  });

  it("meldet nichts bei ungültigem Inhalt, Lesefehler oder Lauf mit Wert aus der Umgebung", async () => {
    const calls: string[] = [];
    for (const read of ["kein json", "[1,2]", undefined]) {
      const ws = new FakeWorkspace();
      plays(ws, read === undefined ? {} : { onAuthRead: read });
      await collect(make().run(withCreds({ [AUTH_SECRET]: VAULT }, (_n, v) => calls.push(v)), ws));
    }
    expect(calls).toEqual([]);
    const ws = new FakeWorkspace();
    plays(ws, { onAuthRead: ROTATED });
    await collect(make().run(withCreds({}, (_n, v) => calls.push(v)), ws));
    expect(calls).toEqual([]);
    expect(ws.execCalls.some((c) => c.cmd[0] === "cat")).toBe(false);
  });

  it("räumt auch nach Fehler und Abbruch auf und meldet dabei den erneuerten Stand", async () => {
    const calls: string[] = [];
    const ws = new FakeWorkspace();
    plays(ws, { onAuthRead: ROTATED });
    ws.spawnHandler = (proc) => {
      if (proc.cmd[0] === "codex") proc.end(1);
    };
    await collect(make().run(withCreds({ [AUTH_SECRET]: VAULT }, (_n, v) => calls.push(v)), ws));
    expect(calls).toEqual([ROTATED]);
    expect(ws.execCalls.at(-1)?.cmd).toEqual(["rm", "-rf", "--", HOME]);
  });

  it("Fehler statt Datei, wenn das Home nicht auf tmpfs liegt (Wert aus dem Tresor)", async () => {
    const ws = new FakeWorkspace();
    plays(ws, { tmpfs: "overlay" });
    const events = await collect(make().run(withCreds({ [AUTH_SECRET]: VAULT }), ws));
    const last = events.at(-1);
    expect(last).toMatchObject({ type: "done", ok: false });
    expect(JSON.stringify(events)).toContain("tmpfs");
    expect(ws.spawns).toHaveLength(0); // nichts geschrieben, kein codex
    expect(ws.execCalls.some((c) => c.cmd[0] === "rm")).toBe(true);
    expect(JSON.stringify(events)).not.toContain(JSON.parse(VAULT).tokens.refresh_token);
  });

  it("task.credentials lässt sich nicht versehentlich serialisieren (Vertrag mit dem Worker, Werte nicht aufzählbar)", () => {
    const view = {};
    Object.defineProperty(view, "values", { value: { [AUTH_SECRET]: VAULT }, enumerable: false });
    expect(JSON.stringify({ credentials: view })).not.toContain("tok-");
  });
});
