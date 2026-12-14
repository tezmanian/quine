import { describe, expect, it } from "vitest";
import { ArgumentError, buildCodexArgs, buildEnv, mcpConfigToml } from "../src/args.js";

describe("buildCodexArgs", () => {
  it("Grundform: exec --json, Bypass nur wegen Sandbox, Prompt über stdin", () => {
    const args = buildCodexArgs({}, "/workspace");
    expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(args).toContain("--ephemeral");
    expect(args.at(-1)).toBe("-");
    expect(args).not.toContain("-m");
  });
  it("Modell und Aufwand", () => {
    const args = buildCodexArgs({ model: "gpt-5.1-codex", effort: "high" }, "/workspace");
    expect(args).toContain("gpt-5.1-codex");
    expect(args).toContain('model_reasoning_effort="high"');
  });
  it("ungültiges Modell oder Aufwand: ArgumentError", () => {
    expect(() => buildCodexArgs({ model: "a b" }, "/w")).toThrow(ArgumentError);
    expect(() => buildCodexArgs({ model: "--x" }, "/w")).toThrow(ArgumentError);
    expect(() => buildCodexArgs({ effort: "max" as "low" }, "/w")).toThrow(ArgumentError);
    expect(() => buildCodexArgs({}, "rel")).toThrow(ArgumentError);
  });
  it("Umgebung: nur CODEX_HOME, keine Anmeldung", () => {
    expect(buildEnv("/tmp/h")).toEqual({ CODEX_HOME: "/tmp/h", NO_COLOR: "1" });
  });
});

describe("mcpConfigToml", () => {
  it("stdio und http; Werte stehen nur in der Konfiguration, nicht in den Argumenten", () => {
    const { toml, skipped } = mcpConfigToml({
      a: { command: "node", args: ["s.js", "--x"], env: { TOKEN: "geheim-wert-1" }, tools: ["ask", "bad name"] },
      b: { kind: "http", url: "https://mcp.example/x", headers: { Authorization: "Bearer geheim-wert-2" } },
    });
    expect(skipped).toEqual([]);
    expect(toml).toContain("[mcp_servers.a]");
    expect(toml).toContain('command = "node"');
    expect(toml).toContain('args = ["s.js", "--x"]');
    expect(toml).toContain('env = { "TOKEN" = "geheim-wert-1" }');
    expect(toml).toContain('enabled_tools = ["ask"]');
    expect(toml).toContain('url = "https://mcp.example/x"');
    expect(toml).toContain('http_headers = { "Authorization" = "Bearer geheim-wert-2" }');
    expect(buildCodexArgs({}, "/w").join(" ")).not.toContain("geheim");
  });
  it("@read wird nicht übergeben (fail closed), leere Liste ergibt leeren Text", () => {
    expect(mcpConfigToml({ r: { command: "x", tools: ["@read"] } })).toEqual({ toml: "", skipped: [{ name: "r", reason: expect.any(String) }] });
    expect(mcpConfigToml({}).toml).toBe("");
  });
  it("Sonderzeichen werden maskiert, ungültige Namen und URLs abgelehnt", () => {
    expect(mcpConfigToml({ a: { command: 'x"\n[evil]' } }).toml).toContain('command = "x\\"\\n[evil]"');
    expect(() => mcpConfigToml({ "a.b": { command: "x" } })).toThrow(ArgumentError);
    expect(() => mcpConfigToml({ a: { kind: "http", url: "ftp://x" } })).toThrow(ArgumentError);
    expect(() => mcpConfigToml({ a: { command: "x", env: { "A B": "1" } } })).toThrow(ArgumentError);
  });
});
