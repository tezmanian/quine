import { describe, expect, it } from "vitest";
import { ArgumentError, allowedTools, buildClaudeArgs, buildEnv, isUuid, mcpConfigJson } from "../src/args.js";
import { detectLimitEvent, detectLimitText, toIso } from "../src/limits.js";
import { BASE_ALLOWED_TOOLS, describeCall, relativeToWorkspace, riskOf } from "../src/tools.js";
import { RUN_ID } from "./helpers.js";

describe("Limit-Erkennung", () => {
  const T = 1796569200;
  const ISO = new Date(T * 1000).toISOString();

  it.each([
    [`Claude AI usage limit reached|${T}`, { limitHit: true, resetsAt: ISO }],
    [`Claude AI usage limit reached|${T * 1000}`, { limitHit: true, resetsAt: ISO }], // Millisekunden
    ["5-hour limit reached ∙ resets 3pm", { limitHit: true }],
    ["You've hit your limit · resets 3pm (Europe/Berlin)", { limitHit: true }],
    ["You've hit your weekly limit", { limitHit: true }],
    ["Weekly limit reached", { limitHit: true }],
    ["Session limit exceeded", { limitHit: true }],
    ["rate limit exceeded", { limitHit: true }],
    [`Usage limit reached. Resets at ${ISO}`, { limitHit: true, resetsAt: ISO }],
    ["You are out of extra usage", { limitHit: true }],
  ])("Limit: %s", (text, expected) => {
    expect(detectLimitText(text)).toEqual(expected);
  });

  it.each([
    "Not logged in · Please run /login",
    "Failed to authenticate. API Error: 401 OAuth access token is invalid.",
    "The file size limit is 5 MB",
    "Fertig",
    "",
    "context window limit approaching",
    "Tests: 3 passed",
  ])("kein Limit: %j", (text) => {
    expect(detectLimitText(text)).toEqual({ limitHit: false });
  });

  it("Zeiten werden nur übernommen, wenn sie plausibel und eindeutig sind", () => {
    expect(toIso(T)).toBe(ISO);
    expect(toIso(String(T))).toBe(ISO);
    expect(toIso(ISO)).toBe(ISO);
    expect(toIso(1000)).toBeUndefined(); // vor 2020
    expect(toIso("morgen")).toBeUndefined();
    expect(toIso("3pm")).toBeUndefined();
    expect(toIso(Number.NaN)).toBeUndefined();
    expect(toIso(undefined)).toBeUndefined();
    expect(toIso({})).toBeUndefined();
  });

  it("rate_limit_event: nur Ablehnungen", () => {
    const ev = (status: string, resetsAt?: number) => ({ type: "rate_limit_event", rate_limit_info: { status, ...(resetsAt === undefined ? {} : { resetsAt }) } });
    expect(detectLimitEvent(ev("rejected", T))).toEqual({ limitHit: true, resetsAt: ISO });
    expect(detectLimitEvent(ev("blocked"))).toEqual({ limitHit: true });
    expect(detectLimitEvent(ev("Exceeded", T))).toEqual({ limitHit: true, resetsAt: ISO });
    expect(detectLimitEvent(ev("allowed", T))).toEqual({ limitHit: false });
    expect(detectLimitEvent(ev("allowed_warning", T))).toEqual({ limitHit: false });
    expect(detectLimitEvent({ type: "rate_limit_event" })).toEqual({ limitHit: false });
    expect(detectLimitEvent({ rate_limit_info: "x" })).toEqual({ limitHit: false });
  });
});

describe("Werkzeuge", () => {
  it("die feste Liste: Lesen, Suchen, Bearbeiten, Schreiben, Bash; kein Netz, keine Unteragenten", () => {
    expect([...BASE_ALLOWED_TOOLS]).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "NotebookEdit", "Bash"]);
    for (const verboten of ["WebFetch", "WebSearch", "Task", "Skill", "Workflow", "CronCreate"]) expect(BASE_ALLOWED_TOOLS).not.toContain(verboten);
  });

  it.each([
    ["Read", "low"],
    ["Edit", "low"],
    ["Write", "low"],
    ["NotebookEdit", "low"],
    ["Grep", "low"],
    ["Bash", "high"],
    ["WebFetch", "high"],
    ["WebSearch", "high"],
    ["Task", "high"],
    ["mcp__factory__ask", "high"],
    ["IrgendwasNeues", "high"],
  ])("Risiko von %s: %s", (tool, risk) => {
    expect(riskOf(tool)).toBe(risk);
  });

  it("describeCall: Befehl (erste Zeile), Pfad, URL nur mit Host, Suchbegriff, sonst der Name", () => {
    expect(describeCall("Bash", { command: "git status\nrm -x" })).toBe("Bash: git status");
    expect(describeCall("Bash", { command: "x".repeat(500) }).length).toBe(206);
    expect(describeCall("Write", { file_path: "/workspace/a.ts", content: "geheim" })).toBe("Write: /workspace/a.ts");
    expect(describeCall("NotebookEdit", { notebook_path: "/workspace/n.ipynb" })).toBe("NotebookEdit: /workspace/n.ipynb");
    expect(describeCall("WebFetch", { url: "https://example.org/pfad?token=abc#x" })).toBe("WebFetch: example.org");
    expect(describeCall("WebFetch", { url: "kaputt" })).toBe("WebFetch: (ungültige URL)");
    expect(describeCall("Grep", { pattern: "TODO" })).toBe("Grep: TODO");
    expect(describeCall("Task", { description: "x" })).toBe("Task");
    expect(describeCall("Task", null)).toBe("Task");
    expect(describeCall("Task", "text")).toBe("Task");
  });

  it("relativeToWorkspace", () => {
    expect(relativeToWorkspace("/workspace/src/a.ts", "/workspace")).toBe("src/a.ts");
    expect(relativeToWorkspace("/workspace/src/a.ts", "/workspace/")).toBe("src/a.ts");
    expect(relativeToWorkspace("/workspaceX/a.ts", "/workspace")).toBe("/workspaceX/a.ts");
    expect(relativeToWorkspace("/etc/passwd", "/workspace")).toBe("/etc/passwd");
    expect(relativeToWorkspace("rel.ts", "/workspace")).toBe("rel.ts");
  });
});

describe("Aufruf von claude", () => {
  const base = { runId: RUN_ID, mcpServers: {} };

  it("genau der Aufruf aus Entscheidung 0008, Punkt 4", () => {
    expect(buildClaudeArgs(base, '{"mcpServers":{}}')).toEqual([
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--session-id",
      RUN_ID,
      "--no-session-persistence",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--strict-mcp-config",
      "--setting-sources",
      "project",
      "--permission-prompts",
      "none",
      "--allowedTools",
      "Read,Glob,Grep,Edit,Write,NotebookEdit,Bash",
    ]);
  });

  it("Modell und Aufwand nur, wenn angegeben", () => {
    const args = buildClaudeArgs({ ...base, model: "claude-opus-5-5", effort: "high" }, "x");
    expect(args.slice(-4)).toEqual(["--model", "claude-opus-5-5", "--effort", "high"]);
    expect(buildClaudeArgs(base, "x")).not.toContain("--model");
    expect(buildClaudeArgs(base, "x")).not.toContain("--effort");
    expect(buildClaudeArgs({ ...base, effort: "low" }, "x").slice(-2)).toEqual(["--effort", "low"]);
  });

  it.each(["--evil", "a b", "x;y", "", "$(x)"])("ungültiges Modell %j wird abgelehnt", (model) => {
    expect(() => buildClaudeArgs({ ...base, model }, "x")).toThrow(ArgumentError);
  });

  it("ungültiger Aufwand und keine UUID als runId werden abgelehnt", () => {
    expect(() => buildClaudeArgs({ ...base, effort: "max" as never }, "x")).toThrow(/effort/);
    expect(() => buildClaudeArgs({ ...base, runId: "run-1" }, "x")).toThrow(/UUID/);
    expect(isUuid(RUN_ID)).toBe(true);
    expect(isUuid("nein")).toBe(false);
    expect(isUuid(`${RUN_ID} --evil`)).toBe(false);
  });

  it("nie --bare, nie --dangerously-skip-permissions, kein Anmeldeordner, kein Token", () => {
    const args = buildClaudeArgs({ ...base, mcpServers: { factory: { command: "node", env: { TOKEN: "geheim" } } } }, "/tmp/x/mcp.json");
    for (const bad of ["--bare", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--permission-mode", "--settings", "--add-dir", "--resume", "--continue"]) {
      expect(args).not.toContain(bad);
    }
    expect(args.join(" ")).not.toContain("geheim");
    expect(args.join(" ")).not.toContain("OAUTH");
  });

  it("MCP-Server: JSON für --mcp-config, Werkzeuge werden freigegeben", () => {
    const servers = { factory: { command: "node", args: ["/opt/mcp.js"], env: { QUINE_URL: "http://x", QUINE_TOKEN: "t" } }, "git-tools": { command: "git-mcp" } };
    expect(JSON.parse(mcpConfigJson(servers))).toEqual({
      mcpServers: {
        factory: { type: "stdio", command: "node", args: ["/opt/mcp.js"], env: { QUINE_URL: "http://x", QUINE_TOKEN: "t" } },
        "git-tools": { type: "stdio", command: "git-mcp" },
      },
    });
    expect(allowedTools(servers)).toEqual([...BASE_ALLOWED_TOOLS, "mcp__factory", "mcp__git-tools"]);
    expect(mcpConfigJson({})).toBe('{"mcpServers":{}}');
    const args = buildClaudeArgs({ ...base, mcpServers: servers }, "/tmp/mcp.json");
    expect(args[args.indexOf("--mcp-config") + 1]).toBe("/tmp/mcp.json");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe(`${BASE_ALLOWED_TOOLS.join(",")},mcp__factory,mcp__git-tools`);
  });

  it.each(["", "a b", "a/b", "a;b", "ü", "x".repeat(65), "--evil"].filter((n) => n !== "--evil"))("ungültiger MCP-Server-Name %j", (name) => {
    expect(() => mcpConfigJson({ [name]: { command: "x" } })).toThrow(ArgumentError);
  });

  it("MCP-Server ohne command wird abgelehnt", () => {
    expect(() => mcpConfigJson({ a: { command: "" } })).toThrow(/command/);
  });

  it("Umgebung: Token, frisches Konfigurationsverzeichnis, keine Selbstaktualisierung und kein unnötiger Verkehr", () => {
    expect(buildEnv("tok", "/tmp/quine-claude-abc123")).toEqual({
      CLAUDE_CODE_OAUTH_TOKEN: "tok",
      CLAUDE_CONFIG_DIR: "/tmp/quine-claude-abc123",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
  });
});

describe("Subagents: Umgebung und --settings (Entscheidung 0049, Baustein B)", () => {
  const base = { runId: RUN_ID, mcpServers: {} };
  const count = (args: string[], flag: string) => args.filter((a) => a === flag).length;

  it("buildEnv setzt die drei Variablen nur mit subagents", () => {
    expect(Object.keys(buildEnv("tok", "/tmp/quine-claude-abc123"))).not.toContain("CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS");
    const env = buildEnv("tok", "/tmp/quine-claude-abc123", { max: 3, bgWaitMs: 3_600_000 });
    expect(env).toMatchObject({ CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "3", CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1", CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "600000" });
  });

  it("die Wartezeit wird auf die Restzeit begrenzt, nie negativ", () => {
    expect(buildEnv("t", "/c", { max: 1, bgWaitMs: 90_000 }).CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("90000");
    expect(buildEnv("t", "/c", { max: 1, bgWaitMs: -5 }).CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
  });

  it("max: ganze Zahl 1–4", () => {
    for (const ok of [1, 2, 4]) expect(buildEnv("t", "/c", { max: ok, bgWaitMs: 1000 }).CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS).toBe(String(ok));
    for (const bad of [0, 5, 8, 9, 1.5, Number.NaN, -1]) expect(() => buildEnv("t", "/c", { max: bad, bgWaitMs: 1000 })).toThrow(ArgumentError);
  });

  it("--settings kommt genau einmal vor und enthält Hook und Skill-Einstellungen", () => {
    const hooks = { hooks: { PreToolUse: [{ matcher: "Agent|Task" }] } };
    const args = buildClaudeArgs(base, "x", { pluginDir: "/tmp/p", names: ["a"], settings: '{"disableBundledSkills":true}' }, undefined, hooks);
    expect(count(args, "--settings")).toBe(1);
    expect(JSON.parse(args[args.indexOf("--settings") + 1]!)).toEqual({ disableBundledSkills: true, ...hooks });
    const disabled = buildClaudeArgs(base, "x", { disable: true }, undefined, hooks);
    expect(count(disabled, "--settings")).toBe(1);
    expect(disabled).toContain("--disable-slash-commands");
    const only = buildClaudeArgs(base, "x", undefined, undefined, hooks);
    expect(JSON.parse(only[only.indexOf("--settings") + 1]!)).toEqual(hooks);
  });

  it("Agent und Task stehen nie in --allowedTools", () => {
    const args = buildClaudeArgs(base, "x", undefined, undefined, { hooks: {} });
    const tools = args[args.indexOf("--allowedTools") + 1]!.split(",");
    expect(tools).not.toContain("Agent");
    expect(tools).not.toContain("Task");
    expect(tools.some((t) => t.startsWith("Agent(") || t.startsWith("Task("))).toBe(false);
  });
});
