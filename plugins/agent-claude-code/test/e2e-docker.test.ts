import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DockerSandboxProvider, resolveConfig } from "@quine/plugin-sandbox-docker";
import type { AgentEvent, Workspace } from "@quine/plugin-sdk";
import { ClaudeCodeAdapter } from "../src/adapter.js";
import { buildClaudeArgs, mcpConfigJson } from "../src/args.js";
import { isDockerEnvironmentError } from "./docker-ready.js";
import { fixturePath, git, task, translate } from "./helpers.js";

/**
 * Ende-zu-Ende ohne Token: Der Adapter läuft gegen die **echte** Docker-Sandbox (Streaming, env, stdin,
 * tmpfs, kill, Zeitlimit), aber statt der echten CLI läuft ein Ersatz-`claude` (ein Shell-Skript, das den
 * Aufruf festhält und einen aufgezeichneten Stream ausgibt). Es beweist die Verdrahtung, nicht das
 * Verhalten der echten CLI: dafür ist `scripts/try-run.ts` da (siehe VERIFIED.md).
 *
 * Läuft nur, wenn ein Docker-Dienst erreichbar ist.
 */
function dockerAvailable(): boolean {
  try {
    const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { timeout: 20_000, encoding: "utf8" });
    return r.status === 0 && r.stdout.trim() !== "";
  } catch {
    return false;
  }
}
const available = dockerAvailable();

const STUB = `#!/bin/sh
# Ersatz für claude (nur in Tests eingehängt): hält den Aufruf fest und gibt einen aufgezeichneten Stream aus.
prompt=$(cat)
out=/workspace/.stub
mkdir -p "$out"
printf '%s\\n' "$@" > "$out/args.txt"
printf '%s' "$prompt" > "$out/stdin.txt"
printenv CLAUDE_CODE_OAUTH_TOKEN > "$out/token.txt"
printenv CLAUDE_CONFIG_DIR > "$out/config-dir.txt"
stat -c %a "$CLAUDE_CONFIG_DIR" > "$out/mode.txt"
stat -f -c %T "$CLAUDE_CONFIG_DIR" > "$out/fstype.txt"
ls -A "$CLAUDE_CONFIG_DIR" > "$out/config-dir-inhalt.txt"
cat "$CLAUDE_CONFIG_DIR/mcp.json" > "$out/mcp.json" 2>/dev/null
case "$prompt" in
  *WARTE*)
    echo '{"type":"system","subtype":"init","claude_code_version":"stub","model":"stub"}'
    sleep 60
    ;;
esac
while IFS= read -r line; do
  printf '%s\\n' "$line"
  sleep 0.3
done < /opt/stub/stream.jsonl
`;

describe.skipIf(!available)("Adapter gegen die echte Docker-Sandbox (Ersatz-claude)", () => {
  const root = mkdtempSync(join(tmpdir(), "quine-agent-e2e-"));
  const workDir = join(root, "sandboxes");
  const stubDir = join(root, "stub");
  const provider = new DockerSandboxProvider(resolveConfig({ workDir, allowLocalRepos: true }));
  const created: string[] = [];
  const TOKEN = "sk-ant-oat01-E2E-nicht-echt-98765";
  let repo: string;
  /** `false`, wenn Docker zwar antwortet, aber das Image nicht lieferbar ist: dann werden die Tests übersprungen. */
  let ready = true;

  beforeAll(async () => {
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(join(stubDir, "claude"), STUB, { mode: 0o755 });
    copyFileSync(fixturePath("success-write-file"), join(stubDir, "stream.jsonl"));
    repo = join(root, "repo");
    mkdirSync(repo);
    await git(repo, "init", "--quiet", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# Test\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "--quiet", "-m", "init");
    // Das erste create baut bei Bedarf das Standard-Image (einige Minuten); das gehört nicht in einen Test mit Zeitlimit.
    try {
      const warmup = await provider.create({ repoUrl: repo, branch: "quine/warmup", networkAllow: [] });
      await provider.destroy(warmup.id);
    } catch (error) {
      // Nur Umgebungsprobleme überspringen (Docker, Image, Container-Start; z. B. Docker Hub 401/429); alles andere bleibt rot.
      if (isDockerEnvironmentError(error)) {
        ready = false;
        console.warn(`Docker-e2e-Tests übersprungen: Docker ist nicht bereit (${error.code}): ${error.message.slice(0, 300)}`);
        return;
      }
      throw error;
    }
  }, 35 * 60_000);

  beforeEach((context) => {
    if (!ready) context.skip();
  });

  afterEach(async () => {
    for (const id of created.splice(0)) await provider.destroy(id).catch(() => undefined);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

  async function sandbox(): Promise<Workspace & { id: string }> {
    const ws = await provider.create({
      repoUrl: repo,
      branch: "quine/e2e",
      networkAllow: [],
      mounts: [
        { host: join(stubDir, "claude"), container: "/usr/local/bin/claude", readOnly: true },
        { host: join(stubDir, "stream.jsonl"), container: "/opt/stub/stream.jsonl", readOnly: true },
      ],
    });
    created.push(ws.id);
    return ws;
  }
  const stubFile = (ws: { id: string }, name: string): string => readFileSync(join(workDir, ws.id, ".stub", name), "utf8");

  it("liefert den Stream fortlaufend als AgentEvents; Aufruf, stdin und env kommen im Container an", async () => {
    const ws = await sandbox();
    const adapter = new ClaudeCodeAdapter({ secrets: async () => TOKEN });
    const t = task({ runId: randomUUID(), prompt: "Lege README-test.md mit einem Satz an.", model: "claude-opus-5-5" });

    const arrivals: { event: AgentEvent; at: number }[] = [];
    for await (const event of adapter.run(t, ws)) arrivals.push({ event, at: Date.now() });

    // Ereignisse wie bei der Übersetzung des Fixtures
    expect(arrivals.map((a) => a.event)).toEqual(translate("success-write-file").events);
    // und verteilt über die Laufzeit des Skripts (0,3 s je Zeile), nicht alle auf einmal am Ende
    const first = arrivals[0]!.at;
    const last = arrivals.at(-1)!.at;
    expect(last - first).toBeGreaterThan(1000);

    // Der Aufruf im Container
    expect(stubFile(ws, "args.txt").trimEnd().split("\n")).toEqual(buildClaudeArgs({ runId: t.runId, mcpServers: {}, model: "claude-opus-5-5" }, mcpConfigJson({})));
    expect(stubFile(ws, "stdin.txt")).toBe("Lege README-test.md mit einem Satz an.");
    expect(stubFile(ws, "token.txt").trim()).toBe(TOKEN);

    // Konfigurationsverzeichnis: frisch, nur für den Prozess lesbar, auf tmpfs, danach weg
    const dir = stubFile(ws, "config-dir.txt").trim();
    expect(dir).toMatch(/^\/tmp\/quine-claude-[A-Za-z0-9]{6}$/);
    expect(stubFile(ws, "mode.txt").trim()).toBe("700");
    expect(stubFile(ws, "fstype.txt").trim()).toBe("tmpfs");
    expect(stubFile(ws, "config-dir-inhalt.txt").trim()).toBe(""); // frisch: nichts vom Host
    expect((await ws.exec(["test", "-e", dir])).code).not.toBe(0);

    // Das Token ist nirgends sonst zu sehen
    const inspect = spawnSync("docker", ["inspect", `quine-sbx-${ws.id}`], { encoding: "utf8" });
    expect(inspect.stdout).not.toContain(TOKEN);
    expect(JSON.stringify(arrivals)).not.toContain(TOKEN);
    expect((await ws.exec(["sh", "-c", 'echo "[$CLAUDE_CODE_OAUTH_TOKEN]"'])).stdout.trim()).toBe("[]");
  }, 120_000);

  it("MCP-Server: Konfiguration liegt als Datei im Konfigurationsverzeichnis (nicht auf der Befehlszeile)", async () => {
    const ws = await sandbox();
    const adapter = new ClaudeCodeAdapter({ secrets: async () => TOKEN });
    const servers = { factory: { command: "node", args: ["/opt/mcp.js"], env: { QUINE_API_TOKEN: "mcp-geheimnis-e2e" } } };
    const t = task({ runId: randomUUID(), mcpServers: servers });
    const events: AgentEvent[] = [];
    for await (const e of adapter.run(t, ws)) events.push(e);
    expect(events.at(-1)).toMatchObject({ type: "done", ok: true });

    const dir = stubFile(ws, "config-dir.txt").trim();
    const args = stubFile(ws, "args.txt").trimEnd().split("\n");
    expect(args[args.indexOf("--mcp-config") + 1]).toBe(`${dir}/mcp.json`);
    expect(args.join(" ")).not.toContain("mcp-geheimnis-e2e");
    expect(JSON.parse(stubFile(ws, "mcp.json"))).toEqual(JSON.parse(mcpConfigJson(servers)));
    expect(args[args.indexOf("--allowedTools") + 1]).toContain("mcp__factory");
  }, 120_000);

  it("cancel beendet den laufenden Prozess in der Sandbox; der Lauf meldet done ok=false", async () => {
    const ws = await sandbox();
    const adapter = new ClaudeCodeAdapter({ secrets: async () => TOKEN });
    const t = task({ runId: randomUUID(), prompt: "WARTE bitte" });
    const events: AgentEvent[] = [];
    const run = (async () => {
      for await (const e of adapter.run(t, ws)) events.push(e);
    })();
    // warten, bis der Ersatz läuft und sein erstes Ereignis geliefert hat (system/init erzeugt keines; deshalb auf die Datei achten)
    for (let i = 0; i < 100; i++) {
      const r = await ws.exec(["test", "-e", "/workspace/.stub/args.txt"]);
      if (r.code === 0) break;
      await new Promise((r2) => setTimeout(r2, 100));
    }
    const started = Date.now();
    await adapter.cancel(t.runId);
    await run;
    expect(Date.now() - started).toBeLessThan(20_000);
    expect(events).toEqual([{ type: "done", ok: false, summary: "Lauf abgebrochen" }]);
    // Der Container lebt weiter und das Konfigurationsverzeichnis ist aufgeräumt.
    expect((await ws.exec(["echo", "lebt"])).stdout.trim()).toBe("lebt");
    expect((await ws.exec(["sh", "-c", "ls -d /tmp/quine-claude-* 2>/dev/null | wc -l"])).stdout.trim()).toBe("0");
  }, 120_000);

  it("Zeitlimit: claude wird beendet, der Lauf meldet done ok=false", async () => {
    const ws = await sandbox();
    const adapter = new ClaudeCodeAdapter({ secrets: async () => TOKEN, timeoutMs: 2000 });
    const events: AgentEvent[] = [];
    const started = Date.now();
    for await (const e of adapter.run(task({ runId: randomUUID(), prompt: "WARTE bitte" }), ws)) events.push(e);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(events.at(-1)).toEqual({ type: "done", ok: false, summary: "Zeitlimit erreicht, claude wurde beendet" });
  }, 120_000);
});

describe.skipIf(available)("Adapter gegen die echte Docker-Sandbox ohne Docker", () => {
  it("übersprungen: kein Docker-Dienst (die Tests oben benötigen ihn)", () => {
    expect(available).toBe(false);
  });
});
