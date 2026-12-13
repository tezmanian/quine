import { describe, expect, it } from "vitest";
import { MAX_PREVIEW_ROUTE_LINES, parsePreviewRouteLine, validatePreviewPath, validatePreviewRoutes, validateSecretName } from "../src/settings.js";

describe("validatePreviewRoutes", () => {
  it.each(["", "\n", "/", "/settings", "/a/b?x=1&y=2", "apps/web/src/app/settings/** => /settings", "apps/web/**/*.css => /, /settings, /about\n/extra", "a/** =>/x"])("gültig: %j", (v) => {
    expect(validatePreviewRoutes(v), v).toBeNull();
  });

  it.each([
    ["settings", "beginnen"],
    ["http://evil.example/", "beginnen"],
    ["//evil.example/x", "//"],
    ["/a/../b", ".."],
    ["/a b", "Zeichen"],
    ["/a\\b", "Zeichen"],
    ["/a\u0000", "Zeichen"],
    ["/a, /b", "Datei-Muster"],
    ["x/** => ", "Leerer"],
    ["x/** => /a,, /b", "Leerer"],
    ["../x/** => /a", ".."],
    ["/abs/** => /a", "relativ"],
    ["a/** => https://x", "beginnen"],
    [`/${"x".repeat(200)}`, "200"],
  ])("ungültig: %j", (v, part) => {
    const reason = validatePreviewRoutes(v);
    expect(reason, v).not.toBeNull();
    expect(reason).toContain(part);
  });

  it("Zeilennummer und Obergrenze", () => {
    expect(validatePreviewRoutes("/a\n\nfoo")).toMatch(/^Zeile 3:/);
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `/r${i}`).join("\n");
    expect(validatePreviewRoutes(lines(MAX_PREVIEW_ROUTE_LINES))).toBeNull();
    expect(validatePreviewRoutes(lines(MAX_PREVIEW_ROUTE_LINES + 1))).toContain("Höchstens");
  });

  it("zerlegt Zeilen", () => {
    expect(parsePreviewRouteLine(" a/** => /x , /y ")).toEqual({ pattern: "a/**", paths: ["/x", "/y"] });
    expect(parsePreviewRouteLine("/x")).toEqual({ paths: ["/x"] });
    expect(validatePreviewPath("/ok")).toBeNull();
  });
});

describe("validateSecretName", () => {
  it("Namen", () => {
    expect(validateSecretName("")).toBeNull();
    expect(validateSecretName("PREVIEW_USER")).toBeNull();
    expect(validateSecretName("GIT_TOKEN")).not.toBeNull();
    expect(validateSecretName("a b")).not.toBeNull();
    expect(validateSecretName("x".repeat(61))).not.toBeNull();
  });
});
