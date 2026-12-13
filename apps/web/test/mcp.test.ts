import { describe, expect, it } from "vitest";
import { agentFormFixture } from "./helpers/mcp-fixtures";
import { EMPTY_FORM, assignedFromForm, buildServer, formFromServer, hostCovers, hostOfUrl, inputFromForm, mapServerProblems, missingSecretsOf, parsePairs, problemsOf, referencedSecrets, sameIds, secretProblem, secretRefName, secretsByScope, testState, toolRows, unknownToolNames, usageOf } from "@/lib/mcp";
import { entryFromForm, fieldVisibility, valuesFromForm, validateAgentForm, visibleFields } from "@/lib/agents";
import type { McpServerView, SecretMeta } from "@/lib/types";

const ctx = { isNew: true, existingIds: [] as string[] };
const http = (over: Partial<typeof EMPTY_FORM> = {}) => ({ ...EMPTY_FORM, id: "gh", name: "GitHub", kind: "http", url: "https://api.github.com/mcp", network: "api.github.com", ...over });

describe("buildServer", () => {
  it("stdio: Argumente zeilenweise, Umgebung als Name=Wert, Verweis bleibt Verweis", () => {
    const { server, problems } = buildServer({ ...EMPTY_FORM, id: "fs", name: "Dateien", command: "npx", args: "-y\n@x/server\n", env: "TOKEN=secret:gh_token\nMODE=ro" }, ctx);
    expect(problems).toEqual([]);
    expect(server).toEqual({ id: "fs", name: "Dateien", kind: "stdio", command: "npx", args: ["-y", "@x/server"], env: { TOKEN: "secret:gh_token", MODE: "ro" }, tools: "read", network: [], enabled: true, internal: false });
  });

  it("http: URL, Kopfzeilen mit Bearer-Verweis, Hosts; keine stdio-Felder", () => {
    const { server, problems } = buildServer(http({ headers: "Authorization=Bearer secret:gh_token", command: "ignoriert" }), ctx);
    expect(problems).toEqual([]);
    expect(server).toMatchObject({ kind: "http", url: "https://api.github.com/mcp", headers: { Authorization: "Bearer secret:gh_token" }, network: ["api.github.com"] });
    expect(server).not.toHaveProperty("command");
  });

  it("Werkzeugmodus: list braucht Namen und schickt sie mit, sonst entfallen sie", () => {
    expect(buildServer(http({ tools: "list", toolNames: "a, b\nc" }), ctx).server).toMatchObject({ tools: "list", toolNames: ["a", "b", "c"] });
    expect(buildServer(http({ tools: "list" }), ctx).problems.map((p) => p.code)).toContain("toolNamesRequired");
    expect(buildServer(http({ tools: "all", toolNames: "a" }), ctx).server).not.toHaveProperty("toolNames");
    expect(buildServer(http({ tools: "x" }), ctx).problems.map((p) => p.code)).toContain("tools");
  });

  it("Vorabprüfung: ID-Muster, doppelte ID, Höchstzahl 10, Name", () => {
    expect(buildServer(http({ id: "Bad Id" }), ctx).problems.map((p) => p.code)).toContain("idPattern");
    expect(buildServer(http(), { isNew: true, existingIds: ["gh"] }).problems.map((p) => p.code)).toContain("idTaken");
    const ten = Array.from({ length: 10 }, (_, i) => `s${i}`);
    expect(buildServer(http(), { isNew: true, existingIds: ten }).problems.map((p) => p.code)).toContain("limit");
    expect(buildServer(http({ name: "" }), ctx).problems.map((p) => p.code)).toContain("name");
    // Beim Bearbeiten keine ID-Prüfung
    expect(buildServer(http(), { isNew: false, existingIds: ["gh"] }).problems).toEqual([]);
  });

  it("http: nur https (außer intern), mindestens der Host der URL unter den Hosts", () => {
    expect(buildServer(http({ url: "http://api.github.com/mcp" }), ctx).problems.map((p) => p.code)).toContain("urlHttps");
    expect(buildServer(http({ url: "http://10.0.0.5/mcp", network: "10.0.0.5", internal: true }), ctx).problems).toEqual([]);
    expect(buildServer(http({ network: "example.org" }), ctx).problems).toContainEqual({ field: "network", code: "hostMissing", params: { host: "api.github.com" } });
    expect(buildServer(http({ network: "*.github.com" }), ctx).problems).toEqual([]);
    expect(buildServer(http({ url: "" }), ctx).problems.map((p) => p.code)).toContain("urlRequired");
    expect(buildServer(http({ url: "kein url" }), ctx).problems.map((p) => p.code)).toContain("urlInvalid");
  });

  it("Zeilen ohne =, doppelte Namen und kaputte Verweise werden gemeldet, ohne Werte zu nennen", () => {
    const r = buildServer(http({ headers: "ohne gleich\nA=1\nA=2\nB=secret:schlecht name" }), ctx);
    const codes = r.problems.map((p) => p.code);
    expect(codes).toEqual(expect.arrayContaining(["pairFormat", "pairDuplicate", "refForm"]));
    expect(JSON.stringify(r.problems)).not.toContain("schlecht name");
    expect(JSON.stringify(r.problems)).not.toContain("ohne gleich");
  });

  it("stdio: Befehl mit Leerzeichen ist ein Problem", () => {
    expect(buildServer({ ...EMPTY_FORM, id: "x", name: "X", command: "npx -y foo" }, ctx).problems.map((p) => p.code)).toContain("command");
  });
});

describe("Formular ↔ Server", () => {
  it("inputFromForm liest Text und Schalter; formFromServer bildet den Server zurück ab", () => {
    const f = new Map([["id", " gh "], ["name", "GH"], ["kind", "http"], ["enabled", "on"], ["network", "a\nb"]]);
    const input = inputFromForm((k) => f.get(k) ?? null);
    expect(input).toMatchObject({ id: "gh", name: "GH", kind: "http", enabled: true, internal: false, network: "a\nb" });
    const server: McpServerView = { id: "s", name: "S", kind: "stdio", command: "npx", args: ["a", "b"], env: { K: "secret:k" }, tools: "list", toolNames: ["t"], network: ["h"], enabled: false, internal: true };
    expect(formFromServer(server)).toMatchObject({ args: "a\nb", env: "K=secret:k", toolNames: "t", network: "h", enabled: false, internal: true });
    const again = buildServer(formFromServer(server), { isNew: false, existingIds: ["s"] });
    expect(again.server).toMatchObject({ command: "npx", args: ["a", "b"], env: { K: "secret:k" }, toolNames: ["t"] });
  });

  it("parsePairs trennt am ersten =", () => {
    expect(parsePairs("A=b=c\n\n  C = d ").map).toEqual({ A: "b=c", C: "d" });
  });
});

describe("Fehler des Servers", () => {
  it("mapServerProblems ordnet nach Feld, Rest bleibt „other“", () => {
    const r = mapServerProblems(["url: nur https", "headers X: Zugangsdaten gehören in den Tresor", "network api.github.com: gesperrt", "etwas anderes"]);
    expect(Object.keys(r.byField).sort()).toEqual(["headers", "network", "url"]);
    expect(r.other).toEqual(["etwas anderes"]);
  });

  it("problemsOf liest details.problems robust", () => {
    expect(problemsOf({ problems: ["a", 3, "b"] })).toEqual(["a", "b"]);
    expect(problemsOf(undefined)).toEqual([]);
    expect(problemsOf("x")).toEqual([]);
  });
});

describe("Werkzeugliste des Tests", () => {
  const tools = [{ name: "write_file", readOnly: false }, { name: "read_file", readOnly: true }, { name: "list_dir", readOnly: true }];
  it("lesend zuerst; bei read nur readOnly freigegeben", () => {
    expect(toolRows(tools, "read")).toEqual([
      { name: "list_dir", readOnly: true, allowed: true },
      { name: "read_file", readOnly: true, allowed: true },
      { name: "write_file", readOnly: false, allowed: false },
    ]);
  });
  it("list: nur die Namen; all: alles", () => {
    expect(toolRows(tools, "list", ["write_file"]).filter((r) => r.allowed).map((r) => r.name)).toEqual(["write_file"]);
    expect(toolRows(tools, "all").every((r) => r.allowed)).toBe(true);
    expect(unknownToolNames(tools, ["write_file", "gibtsnicht"])).toEqual(["gibtsnicht"]);
  });
});

describe("testState (Zeitgrenze)", () => {
  it("none/ausstehend/läuft/fertig/Fehler", () => {
    expect(testState(undefined, 0)).toBe("idle");
    expect(testState({ status: "none" }, 0)).toBe("idle");
    expect(testState({ status: "pending" }, 1000)).toBe("pending");
    expect(testState({ status: "running" }, 1000)).toBe("running");
    expect(testState({ status: "done", result: { ok: true, tools: [] } }, 1000)).toBe("ok");
    expect(testState({ status: "done", result: { ok: false, error: "x" } }, 1000)).toBe("failed");
  });
  it("ohne Ergebnis nach der Zeitgrenze: keine Antwort statt endlosem Warten; ein Ergebnis gilt immer", () => {
    expect(testState({ status: "pending" }, 60_000)).toBe("timeout");
    expect(testState({ status: "running" }, 120_000)).toBe("timeout");
    expect(testState({ status: "done", result: { ok: true } }, 999_999)).toBe("ok");
  });
});

describe("Geheimnisse", () => {
  const secrets: SecretMeta[] = [
    { scope: "p1", name: "b", updatedBy: "ada", updatedAt: "2026-12-12T10:00:00Z", usedBy: ["s2", "s1"] },
    { scope: "global", name: "z", updatedBy: "ada", updatedAt: "2026-12-12T10:00:00Z", usedBy: [] },
    { scope: "global", name: "a", updatedBy: "ada", updatedAt: "2026-12-12T10:00:00Z", usedBy: [] },
    { scope: "p0", name: "c", updatedBy: "ada", updatedAt: "2026-12-12T10:00:00Z", usedBy: [] },
  ];
  it("Verweise: Name, Präfix Bearer, fehlende Geheimnisse einer Vorlage", () => {
    expect(secretRefName("secret:abc")).toBe("abc");
    expect(secretRefName("Bearer secret:abc")).toBe("abc");
    expect(secretRefName("klartext")).toBeUndefined();
    const tpl = { headers: { Authorization: "Bearer secret:gh" }, env: { A: "secret:other", B: "x" } };
    expect(referencedSecrets(tpl).sort()).toEqual(["gh", "other"]);
    expect(missingSecretsOf(tpl, [{ scope: "global", name: "gh" }], "p1")).toEqual(["other"]);
    expect(missingSecretsOf(tpl, [{ scope: "p1", name: "other" }, { scope: "p2", name: "gh" }], "p1")).toEqual(["gh"]);
  });
  it("secretsByScope: global zuerst, Verwendung sortiert", () => {
    const groups = secretsByScope(secrets);
    expect(groups.map((g) => g.scope)).toEqual(["global", "p0", "p1"]);
    expect(groups[0]?.secrets.map((s) => s.name)).toEqual(["a", "z"]);
    expect(usageOf(secrets[0] as SecretMeta)).toEqual(["s1", "s2"]);
  });
  it("secretProblem prüft Geltungsbereich, Name und Wert", () => {
    expect(secretProblem("global", "GH_TOKEN", "x")).toBeUndefined();
    expect(secretProblem("bad scope", "n", "x")).toBe("scope");
    expect(secretProblem("global", "bad name", "x")).toBe("name");
    expect(secretProblem("global", "n", "")).toBe("value");
  });
});

describe("Hosts", () => {
  it("hostOfUrl und hostCovers", () => {
    expect(hostOfUrl("https://API.GitHub.com:8443/x")).toBe("api.github.com");
    expect(hostOfUrl("nonsense")).toBeUndefined();
    expect(hostCovers("api.github.com", "api.github.com")).toBe(true);
    expect(hostCovers("https://api.github.com:443", "api.github.com")).toBe(true);
    expect(hostCovers("*.github.com", "api.github.com")).toBe(true);
    expect(hostCovers("*.github.com", "github.com")).toBe(false);
  });
});

describe("Zuordnung im Agenten", () => {
  it("Mehrfachauswahl: nur gültige Kennungen, ohne Duplikate; sameIds ohne Reihenfolge", () => {
    expect(assignedFromForm(["a", " b ", "a", "Bad Id", ""])).toEqual(["a", "b"]);
    expect(sameIds(["a", "b"], ["b", "a"])).toBe(true);
    expect(sameIds(["a"], [])).toBe(false);
  });

  const { defaults } = agentFormFixture();
  it("fieldVisibility: mcpHttp=false blendet die Zuordnung aus, sonst sichtbar", () => {
    expect(fieldVisibility({ mcpHttp: false }).mcpServers).toBe(false);
    expect(visibleFields(fieldVisibility({ mcpHttp: false }))).not.toContain("mcpServers");
    expect(fieldVisibility({ mcpHttp: true }).mcpServers).toBe(true);
    expect(fieldVisibility(undefined).mcpServers).toBe(true);
    expect(visibleFields(fieldVisibility(undefined))).toContain("mcpServers");
  });

  it("valuesFromForm/entryFromForm: Zuordnung wird überschrieben, wenn sie vom Standard abweicht", () => {
    const values = valuesFromForm((k) => (k === "fields" ? "name,mcpServers" : k === "name" ? "Plan" : k === "mcpServers" ? "gh,fs" : null));
    expect(values.mcpServers).toEqual(["gh", "fs"]);
    expect(entryFromForm({ id: "a", role: "planner", defaults: defaults.planner, values })).toMatchObject({ id: "a", mcpServers: ["gh", "fs"] });
    const none = valuesFromForm((k) => (k === "fields" ? "mcpServers" : k === "mcpServers" ? "" : null));
    expect(none.mcpServers).toEqual([]);
    expect(entryFromForm({ id: "a", role: "planner", defaults: defaults.planner, values: none })).not.toHaveProperty("mcpServers");
  });

  it("validateAgentForm: höchstens 5 MCP-Server je Agent", () => {
    expect(validateAgentForm({ mcpServers: ["a", "b", "c", "d", "e"], name: "x" }, { role: "planner", otherActive: 0 }).mcpServers).toBeUndefined();
    expect(validateAgentForm({ mcpServers: ["a", "b", "c", "d", "e", "f"], name: "x" }, { role: "planner", otherActive: 0 }).mcpServers).toBe("mcpTooMany");
  });
});
