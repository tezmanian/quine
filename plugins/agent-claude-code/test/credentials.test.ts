import { describe, expect, it } from "vitest";
import type { AgentTask } from "@quine/plugin-sdk";
import { ClaudeCodeAdapter, TOKEN_SECRET } from "../src/adapter.js";
import { FakeWorkspace, collect, fixtureLines, task } from "./helpers.js";

// Beispielwerte nur zur Laufzeit zusammengesetzt
const VAULT_TOKEN = ["vault", "token", "nicht-echt", "1234567890"].join("-");
const ENV_TOKEN = ["env", "token", "nicht-echt", "1234567890"].join("-");

const withCreds = (values: Record<string, string>): AgentTask => ({ ...task(), credentials: { values, refreshed: () => undefined } }) as AgentTask;
const make = (secrets: (n: string) => Promise<string | undefined>) => new ClaudeCodeAdapter({ secrets });

function plays(ws: FakeWorkspace): void {
  ws.spawnHandler = (proc) => {
    proc.push(...fixtureLines("success-write-file"));
    proc.end(0);
  };
}

describe("Zugangsdaten aus dem Tresor (Entscheidung 0048)", () => {
  it("nimmt den Wert aus task.credentials vor der Umgebung; er geht nur in die Umgebung des claude-Prozesses", async () => {
    const calls: string[] = [];
    const ws = new FakeWorkspace();
    plays(ws);
    await collect(make(async (n) => (calls.push(n), ENV_TOKEN)).run(withCreds({ [TOKEN_SECRET]: VAULT_TOKEN }), ws));
    const claude = ws.spawns.find((p) => p.cmd[0] === "claude")!;
    expect(claude.opts.env?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(VAULT_TOKEN);
    expect(JSON.stringify(claude.cmd)).not.toContain(VAULT_TOKEN);
    expect(JSON.stringify(ws.execCalls)).not.toContain(VAULT_TOKEN);
    expect(calls).toEqual([]); // Der Wert der Umgebung wird nicht gebraucht
  });

  it("ohne Wert im Task gilt die Umgebung wie bisher", async () => {
    const ws = new FakeWorkspace();
    plays(ws);
    await collect(make(async () => ENV_TOKEN).run(task(), ws));
    expect(ws.spawns.find((p) => p.cmd[0] === "claude")!.opts.env?.["CLAUDE_CODE_OAUTH_TOKEN"]).toBe(ENV_TOKEN);
  });

  it("maskiert den Tresor-Wert in Fehlertexten", async () => {
    const ws = new FakeWorkspace();
    ws.spawnHandler = (proc) => void proc.stderrAdd(`fehler mit ${VAULT_TOKEN}\n`).end(1);
    const events = await collect(make(async () => undefined).run(withCreds({ [TOKEN_SECRET]: VAULT_TOKEN }), ws));
    expect(JSON.stringify(events)).not.toContain(VAULT_TOKEN);
  });
});
