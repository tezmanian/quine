import { describe, expect, it } from "vitest";
import { ArgumentError, PROMPT_ARG, buildEnv, buildGeminiArgs, buildSettings } from "../src/args.js";

describe("buildGeminiArgs", () => {
  it("Grundform: stream-json, yolo nur wegen Sandbox, Prompt nicht auf der Befehlszeile", () => {
    const args = buildGeminiArgs({}, "/workspace");
    expect(args).toEqual(["--output-format", "stream-json", "--yolo", "-p", PROMPT_ARG]);
    expect(args).not.toContain("-m");
  });
  it("Modell", () => {
    expect(buildGeminiArgs({ model: "gemini-2.5-flash" }, "/workspace")).toContain("gemini-2.5-flash");
  });
  it("ungültiges Modell oder Pfad: ArgumentError", () => {
    expect(() => buildGeminiArgs({ model: "a b" }, "/w")).toThrow(ArgumentError);
    expect(() => buildGeminiArgs({ model: "--x" }, "/w")).toThrow(ArgumentError);
    expect(() => buildGeminiArgs({}, "rel")).toThrow(ArgumentError);
  });
  it("Umgebung: Home immer, API-Schlüssel nur wenn gesetzt", () => {
    expect(buildEnv("/tmp/h")).toEqual({ HOME: "/tmp/h", GEMINI_CLI_HOME: "/tmp/h", NO_COLOR: "1", CI: "1" });
    const key = ["AI", "za", "beispiel-nur-zur-laufzeit"].join("");
    expect(buildEnv("/tmp/h", key)["GEMINI_API_KEY"]).toBe(key);
    expect(buildEnv("/tmp/h", "")).not.toHaveProperty("GEMINI_API_KEY");
  });
});

describe("buildSettings", () => {
  it("Anmeldeart und stdio-Server; Werte nur in den Einstellungen, nicht in den Argumenten", () => {
    const { settings, count, skipped } = buildSettings({ a: { command: "node", args: ["s.js"], env: { TOKEN: "geheim-wert-1" }, tools: ["ask", "bad name"] } }, "oauth-personal");
    expect(skipped).toEqual([]);
    expect(count).toBe(1);
    expect(settings).toMatchObject({
      security: { auth: { selectedType: "oauth-personal" } },
      mcpServers: { a: { command: "node", args: ["s.js"], env: { TOKEN: "geheim-wert-1" }, includeTools: ["ask"] } },
    });
    expect(buildGeminiArgs({}, "/w").join(" ")).not.toContain("geheim");
  });
  it("HTTP und @read werden nicht übergeben (fail closed), ohne Server kein mcpServers", () => {
    const r = buildSettings({ h: { kind: "http", url: "https://x.example" }, r: { command: "x", tools: ["@read"] } }, "gemini-api-key");
    expect(r.count).toBe(0);
    expect(r.skipped.map((s) => s.name)).toEqual(["h", "r"]);
    expect(r.settings).not.toHaveProperty("mcpServers");
    expect(r.settings).toMatchObject({ security: { auth: { selectedType: "gemini-api-key" } } });
  });
  it("ungültige Namen werden abgelehnt", () => {
    expect(() => buildSettings({ "a.b": { command: "x" } }, "oauth-personal")).toThrow(ArgumentError);
    expect(() => buildSettings({ a: { command: "x", env: { "A B": "1" } } }, "oauth-personal")).toThrow(ArgumentError);
    expect(() => buildSettings({ a: { command: "" } }, "oauth-personal")).toThrow(ArgumentError);
  });
});
