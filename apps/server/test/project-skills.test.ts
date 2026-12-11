import { describe, expect, it } from "vitest";
import { ProjectSkills, reconcile, skillsReportSchema } from "../src/project-skills.js";
import { tempDir } from "./helpers.js";

const log = { debug() {}, info() {}, warn() {}, error() {} };

describe("reconcile", () => {
  const present = ["lint", "test"];
  it("all: alle vorhandenen", () => expect(reconcile("all", present)).toEqual({ available: ["lint", "test"], missing: [] }));
  it("none: nichts", () => expect(reconcile("none", present)).toEqual({ available: [], missing: [] }));
  it("Liste: vorhandene und fehlende, ohne Duplikate", () => expect(reconcile(" test , fehlt,test", present)).toEqual({ available: ["test"], missing: ["fehlt"] }));
  it("ungültige Regel gilt wie none", () => expect(reconcile("all,lint", present)).toEqual({ available: [], missing: [] }));
});

describe("ProjectSkills", () => {
  const make = (dir = tempDir()) => new ProjectSkills({ dataDir: dir, log, now: () => new Date("2026-12-11T10:00:00Z") });
  it("speichert sortiert und liest nach Neustart wieder", async () => {
    const dir = tempDir();
    expect(await make(dir).get("p1")).toBeUndefined();
    await make(dir).set("p1", { names: ["b", "a", "b"], paths: [".claude/skills"] });
    expect(await make(dir).get("p1")).toEqual({ names: ["a", "b"], paths: [".claude/skills"], checkedAt: "2026-12-11T10:00:00.000Z" });
    expect(await make(dir).get("p2")).toBeUndefined();
  });
  it("lehnt unsichere Projektkennungen ab", async () => {
    await expect(make().set("../x", { names: [], paths: [] })).rejects.toThrow();
  });
  it("Meldung: ungültige Namen und Pfade werden abgelehnt", () => {
    const ok = { lockToken: "t", names: ["lint"], paths: [".claude/skills"] };
    expect(skillsReportSchema.safeParse(ok).success).toBe(true);
    expect(skillsReportSchema.safeParse({ ...ok, names: ["a/b"] }).success).toBe(false);
    expect(skillsReportSchema.safeParse({ ...ok, paths: ["/abs"] }).success).toBe(false);
  });
});
