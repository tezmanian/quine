import { describe, expect, it } from "vitest";
import { formProblem, formatTime, hasOwnValue, lastChange, sortSecrets, sourceKey } from "@/lib/agent-secrets";

const base = { global: null, overrides: [] };

describe("sourceKey", () => {
  it("übernimmt die Quelle; nicht gesetzt mit unbekannter .env heißt unbekannt, nicht „nicht gesetzt“", () => {
    expect(sourceKey({ source: "project", env: "unset" })).toBe("project");
    expect(sourceKey({ source: "global", env: "unknown" })).toBe("global");
    expect(sourceKey({ source: "env", env: "set" })).toBe("env");
    expect(sourceKey({ source: "none", env: "unset" })).toBe("none");
    expect(sourceKey({ source: "none", env: "unknown" })).toBe("unknown");
  });
});

describe("sortSecrets", () => {
  it("sortiert nach Name, ohne die Eingabe zu ändern", () => {
    const input = [{ name: "CODEX_AUTH_JSON" }, { name: "ANTHROPIC" }, { name: "CLAUDE_CODE_OAUTH_TOKEN" }];
    expect(sortSecrets(input).map((s) => s.name)).toEqual(["ANTHROPIC", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_AUTH_JSON"]);
    expect(input[0]?.name).toBe("CODEX_AUTH_JSON");
  });
});

describe("Zeit und letzte Änderung", () => {
  it("kürzt auf Minuten", () => expect(formatTime("2026-12-12T10:15:42.000Z")).toBe("2026-12-12 10:15"));
  it("global und je Projekt", () => {
    const secret = { global: { updatedBy: "ada", updatedAt: "2026-12-12T10:15:00.000Z" }, overrides: [{ projectId: "p1", updatedBy: "bob", updatedAt: "2026-12-13T08:00:00.000Z" }] };
    expect(lastChange(secret)).toEqual({ by: "ada", at: "2026-12-12 10:15" });
    expect(lastChange(secret, "p1")).toEqual({ by: "bob", at: "2026-12-13 08:00" });
    expect(lastChange(secret, "p2")).toBeUndefined();
    expect(hasOwnValue(secret, "p2")).toBe(false);
    expect(hasOwnValue(base)).toBe(false);
    expect(hasOwnValue(secret)).toBe(true);
  });
});

describe("formProblem", () => {
  it("leerer Name oder leerer Wert wird abgewiesen, der Wert steht nie in der Meldung", () => {
    expect(formProblem("", "x")).toBe("name");
    expect(formProblem("N", "   ")).toBe("value");
    expect(formProblem("N", "x")).toBeUndefined();
  });
});
