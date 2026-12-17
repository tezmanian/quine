import { describe, expect, it } from "vitest";
import { REGISTRY, SECTIONS } from "../src/settings.js";

const def = (key: string) => {
  const d = REGISTRY.find((e) => e.key === key);
  if (!d) throw new Error(`fehlt: ${key}`);
  return d;
};

describe("Einstellungen quality.*", () => {
  it("Scorecard ist standardmäßig aus und im Abschnitt quality", () => {
    expect(def("quality.scorecard")).toMatchObject({ type: "bool", scope: "project", default: false, section: "quality" });
    expect(SECTIONS.some((s) => s.id === "quality")).toBe(true);
  });

  it("jede Prüfung hat eine Stufe; docs erlaubt nur info und warn (block wird abgelehnt)", () => {
    for (const id of ["coverage", "lint", "bundle", "audit"]) expect(def(`quality.${id}.level`)).toMatchObject({ type: "choice", options: ["info", "warn", "block"], default: "warn" });
    const docs = def("quality.docs.level");
    expect(docs).toMatchObject({ options: ["info", "warn"] });
    expect(docs.schema.safeParse("block").success).toBe(false);
    expect(docs.schema.safeParse("warn").success).toBe(true);
  });

  it("Standards und Grenzen", () => {
    expect(def("quality.audit.command").default).toBe("pnpm audit --prod --json");
    expect(def("quality.lint.command").default).toBe("");
    expect(def("quality.coverage.tolerance").default).toBe(0);
    expect(def("quality.timeoutMinutes").schema.safeParse(0).success).toBe(false);
  });

  it("quality.audit.format: Auswahl der Audit-Parser, Standard npm-audit (wie bisher), Ungültiges wird abgelehnt", () => {
    const d = def("quality.audit.format");
    expect(d).toMatchObject({ type: "choice", scope: "project", section: "quality", default: "npm-audit", options: ["composer-audit", "npm-audit", "osv"] });
    for (const v of ["composer-audit", "npm-audit", "osv"]) expect(d.schema.safeParse(v).success).toBe(true);
    for (const v of ["yarn", "", 1, null]) expect(d.schema.safeParse(v).success).toBe(false);
  });

  it("quality.bundle.paths prüft die Muster wie artifacts.paths", () => {
    const d = def("quality.bundle.paths");
    expect(d.schema.safeParse("dist/**\nbuild/*.js").success).toBe(true);
    expect(d.schema.safeParse("../etc/**").success).toBe(false);
    expect(d.schema.safeParse("/abs/**").success).toBe(false);
  });
});
