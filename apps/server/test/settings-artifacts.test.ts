import { describe, expect, it } from "vitest";
import { MAX_ARTIFACT_GLOBS, MAX_ARTIFACT_GLOBS_LENGTH, parseArtifactGlobs, validateArtifactGlobs, type SettingsView } from "../src/settings.js";
import { setup } from "./helpers.js";

describe("validateArtifactGlobs", () => {
  it.each(["", "\n", "apps/web/playwright-report/**", "coverage/lcov-report/**\nplaywright-report/*.html\n\n**/screenshots/*.png", "a/b?.png", "**", "x.y-z_1/*", "a\r\nb"])("gültig: %j", (v) => {
    expect(validateArtifactGlobs(v), v).toBeNull();
  });

  it.each([
    ["/abs/path", "relativ"],
    ["../x", ".."],
    ["a/../b", ".."],
    ["a/./b", "."],
    ["./a", "."],
    ["a\\b", "\\"],
    ["C:/x", "relativ"],
    [".git/config", ".git"],
    ["x/.git/**", ".git"],
    [".quine/**", ".quine"],
    ["a//b", "leer"],
    ["a/", "/ enden"],
    ["a b", "Zeichen"],
    ["a{b,c}", "Zeichen"],
    ["a[0-9]", "Zeichen"],
    ["!a", "Zeichen"],
    ["a**b", "**"],
    ["ä/x", "Zeichen"],
    ["a\tb", "Steuerzeichen"],
    ["a\u0000b", "Steuerzeichen"],
    ["x".repeat(201), "200"],
  ])("ungültig: %j", (v, part) => {
    const reason = validateArtifactGlobs(v);
    expect(reason, v).not.toBeNull();
    expect(reason).toContain(part);
  });

  it("Grenzen: 20 Muster gehen, 21 nicht; Zeilennummer in der Meldung", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `d${i}/**`).join("\n");
    expect(validateArtifactGlobs(lines(MAX_ARTIFACT_GLOBS))).toBeNull();
    expect(validateArtifactGlobs(lines(MAX_ARTIFACT_GLOBS + 1))).toContain("Höchstens 20");
    expect(validateArtifactGlobs("ok/**\n../x")).toContain("Zeile 2");
    expect(parseArtifactGlobs(" a \n\nb\na\n")).toEqual(["a", "b"]);
  });
});

describe("artifacts.paths im Register und in den Projekteinstellungen", () => {
  it("Register: je Projekt, mehrzeilig, Format glob-list, Standard leer, Abschnitt artifacts", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "artifacts.paths")).toMatchObject({ scope: "project", type: "string", default: "", format: "glob-list", multiline: true, maxLength: MAX_ARTIFACT_GLOBS_LENGTH, section: "artifacts" });
    expect(r.json.sections.some((s) => s.id === "artifacts")).toBe(true);
  });

  it("PATCH /projects/:id/settings: gültig wird gespeichert und dem Worker gemeldet, ungültig 400", async () => {
    const h = await setup();
    const p = await h.project();
    const ok = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "artifacts.paths": "apps/web/playwright-report/**\ncoverage/**" });
    expect(ok.status).toBe(200);
    for (const bad of ["../x", "/etc/**", ".git/**", Array.from({ length: 21 }, (_, i) => `a${i}`).join("\n"), "x".repeat(MAX_ARTIFACT_GLOBS_LENGTH + 1)]) {
      const res = await h.api("PATCH", `/api/projects/${p.id}/settings`, { "artifacts.paths": bad });
      expect(res.status, bad.slice(0, 20)).toBe(400);
    }
    const r = await h.worker<{ projects: Record<string, Record<string, unknown>> }>("/settings", { workerId: "w", effective: { "worker.concurrency": { value: 1, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });
    expect(r.json.projects[p.id]?.["artifacts.paths"]).toBe("apps/web/playwright-report/**\ncoverage/**");
  });
});
