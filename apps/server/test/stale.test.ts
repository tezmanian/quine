import { describe, expect, it } from "vitest";
import { isStale, shouldUpdate } from "../src/stale.js";

describe("isStale", () => {
  it("Überschneidung der Code-Dateien: veraltet", () => {
    expect(isStale(["src/a.ts", "src/b.ts"], ["src/b.ts", "x.ts"])).toBe(true);
  });
  it("nur *.md gemeinsam: nicht veraltet", () => {
    expect(isStale(["README.md", "src/a.ts"], ["README.md", "docs/SPEC.MD"])).toBe(false);
  });
  it("leere Schnittmenge: nicht veraltet", () => {
    expect(isStale(["src/a.ts"], ["src/b.ts"])).toBe(false);
    expect(isStale([], ["src/b.ts"])).toBe(false);
    expect(isStale(["src/a.ts"], [])).toBe(false);
  });
  it("Umbenennung: alter Pfad zählt mit", () => {
    expect(isStale(["src/new.ts", "src/old.ts"], ["src/old.ts"])).toBe(true);
  });
});

describe("shouldUpdate", () => {
  it("off: nie", () => expect(shouldUpdate("off", 3, ["a.ts"], ["a.ts"])).toBe(false));
  it("main nicht weiter: nie", () => {
    expect(shouldUpdate("always", 0, ["a.ts"], ["a.ts"])).toBe(false);
    expect(shouldUpdate("overlap", 0, ["a.ts"], ["a.ts"])).toBe(false);
  });
  it("always: auch ohne Überschneidung", () => expect(shouldUpdate("always", 1, ["a.ts"], ["b.ts"])).toBe(true));
  it("overlap: nur mit Überschneidung", () => {
    expect(shouldUpdate("overlap", 1, ["a.ts"], ["b.ts"])).toBe(false);
    expect(shouldUpdate("overlap", 1, ["a.ts"], ["a.ts"])).toBe(true);
  });
});
