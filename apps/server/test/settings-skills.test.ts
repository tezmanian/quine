import { describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../src/settings.js";
import { validateSkillInvoke, validateSkillList } from "../src/settings.js";
import { setup } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
type Own = { settings: { key: string; own: unknown; value: unknown }[] };
const ROLES = ["planner", "implementer", "reviewer"] as const;

describe("validateSkillList", () => {
  it("all, none und Listen gültiger Namen sind ok (auch unbekannte Namen, Leerraum)", () => {
    for (const v of ["all", "none", "a", "build, test-it", "a.b_c,D-1", " all "]) expect(validateSkillList(v), v).toBeNull();
  });
  it("leer, leere Teile, all/none in der Liste und Pfadtricks sind ungültig", () => {
    for (const v of ["", "  ", "a,,b", "a,", "all,a", "a,none", "../x", "a/b", ".hidden", "a b", "x".repeat(65), "ä"]) expect(validateSkillList(v), v).not.toBeNull();
  });
});

describe("skills.* im Register", () => {
  it("drei Einträge, nur je Projekt, Standard all, Abschnitt skills", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.sections.find((s) => s.id === "skills")?.title).toBe("Skills");
    for (const role of ROLES) {
      expect(r.json.registry.find((e) => e.key === `skills.${role}`)).toMatchObject({ scope: "project", type: "string", default: "all", maxLength: 1000, format: "skill-list", section: "skills" });
      expect(r.json.global).not.toHaveProperty(`skills.${role}`);
    }
  });

  it("gültige Werte werden gespeichert, ungültige abgelehnt, null setzt zurück", async () => {
    const h = await setup();
    const p = await h.project();
    const path = `/api/projects/${p.id}/settings`;
    expect((await h.api("PATCH", path, { "skills.planner": "none", "skills.implementer": "lint, test" })).status).toBe(200);
    const get = await h.api<Own>("GET", path);
    expect(get.json.settings.find((s) => s.key === "skills.planner")).toMatchObject({ own: "none", value: "none" });
    expect(get.json.settings.find((s) => s.key === "skills.reviewer")).toMatchObject({ own: null, value: "all" });
    for (const bad of ["../x", "all,a", "", "a,,b"]) {
      const r = await h.api<ErrorReply>("PATCH", path, { "skills.reviewer": bad });
      expect(r.status, bad).toBe(400);
      expect(r.json.error.message).toContain("skills.reviewer");
    }
    const num = await h.api<ErrorReply>("PATCH", path, { "skills.reviewer": 5 });
    expect(num.json.error.message).toContain("skills.reviewer muss ein Text sein");
    const long = await h.api<ErrorReply>("PATCH", path, { "skills.reviewer": "a,".repeat(600) + "a" });
    expect(long.status).toBe(400);
    expect((await h.api("PATCH", path, { "skills.planner": null })).status).toBe(200);
    const again = await h.api<Own>("GET", path);
    expect(again.json.settings.find((s) => s.key === "skills.planner")).toMatchObject({ own: null, value: "all" });
  });

  it("global gesetzt wird abgelehnt", async () => {
    const h = await setup();
    expect((await h.api("PATCH", "/api/settings", { "skills.planner": "none" })).status).toBe(400);
  });

  it("POST /worker/settings liefert skills.* unter projects[<id>]", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "skills.implementer": "lint,test", "skills.reviewer": "none" });
    const r = await h.worker<{ projects: Record<string, Record<string, unknown>> }>("/settings", { workerId: "w", effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });
    expect(r.status).toBe(200);
    expect(r.json.projects[p.id]).toEqual({ "skills.implementer": "lint,test", "skills.reviewer": "none" });
  });
});

describe("skills.<rolle>.invoke", () => {
  it("validateSkillInvoke: leer und Listen gültiger Namen ok; all/none, Präfix, Duplikat, Zeichen, zu viele ungültig", () => {
    for (const v of ["", "  ", "a", "b, a.c_d-1"]) expect(validateSkillInvoke(v), v).toBeNull();
    for (const v of ["all", "none", "a,all", "quine:a", "repo:a", "a,a", "a,,b", "a,", "../x", "a/b", "a b", "ä", Array.from({ length: 11 }, (_, i) => `s${i}`).join(",")]) expect(validateSkillInvoke(v), v).not.toBeNull();
  });

  it("vier Einträge im Register: je Projekt, Standard leer; speichern, ablehnen, zurücksetzen, an den Worker", async () => {
    const h = await setup();
    const reg = await h.api<SettingsView>("GET", "/api/settings");
    for (const role of ["planner", "plan-critic", "implementer", "reviewer"]) {
      expect(reg.json.registry.find((e) => e.key === `skills.${role}.invoke`)).toMatchObject({ scope: "project", type: "string", default: "", maxLength: 1000, format: "skill-invoke", section: "skills" });
    }
    const p = await h.project();
    const path = `/api/projects/${p.id}/settings`;
    expect((await h.api("PATCH", path, { "skills.planner.invoke": "spec, plan" })).status).toBe(200);
    const get = await h.api<Own>("GET", path);
    expect(get.json.settings.find((s) => s.key === "skills.planner.invoke")).toMatchObject({ own: "spec, plan" });
    expect(get.json.settings.find((s) => s.key === "skills.reviewer.invoke")).toMatchObject({ own: null, value: "" });
    for (const bad of ["all", "a,a", "quine:a", "x/y", "a,".repeat(600) + "a"]) {
      const r = await h.api<ErrorReply>("PATCH", path, { "skills.reviewer.invoke": bad });
      expect(r.status, bad).toBe(400);
    }
    expect((await h.api<ErrorReply>("PATCH", path, { "skills.reviewer.invoke": 5 })).json.error.message).toContain("skills.reviewer.invoke muss ein Text sein");
    expect((await h.api("PATCH", "/api/settings", { "skills.planner.invoke": "spec" })).status).toBe(400);
    const w = await h.worker<{ projects: Record<string, Record<string, unknown>> }>("/settings", { workerId: "w", effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });
    expect(w.json.projects[p.id]).toEqual({ "skills.planner.invoke": "spec, plan" });
    expect((await h.api("PATCH", path, { "skills.planner.invoke": null })).status).toBe(200);
  });
});

describe("skills.paths im Register", () => {
  it("Standard, nur je Projekt, Format path-list; Prüfung", async () => {
    const { validatePathList } = await import("../src/settings.js");
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.registry.find((e) => e.key === "skills.paths")).toMatchObject({ scope: "project", type: "string", default: ".claude/skills, .agents/skills", format: "path-list", section: "skills" });
    for (const v of [".claude/skills", "a/b, c", ".claude/skills, .agents/skills"]) expect(validatePathList(v), v).toBeNull();
    for (const v of ["", "a,,b", "../x", "a/../b", "/abs", "a,a", "a,b,c,d,e,f", "a\\b"]) expect(validatePathList(v), v).not.toBeNull();
  });
});
