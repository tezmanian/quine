import { describe, expect, it } from "vitest";
import {
  agentPluginNames,
  capabilitiesOf,
  disabledAgentPlugins,
  entriesOf,
  entryFromForm,
  fieldVisibility,
  focusRequired,
  groupKind,
  hasUsage,
  historyLine,
  isCustomized,
  isLegacyAgentSetting,
  moveAgent,
  roleGroups,
  setEnabled,
  skillsSummary,
  suggestId,
  validateAgentForm,
  valuesFromForm,
  visibleFields,
  withoutLegacyAgentSettings,
} from "@/lib/agents";
import type { AgentFields, AgentHistoryEntry, AgentRoleId, AgentView } from "@/lib/types";
import { ctxDe, ctxEn } from "./helpers/i18n";

const base: AgentFields = { name: "Standard", plugin: "claude-code", model: "", effort: "", focus: "", prompt: "", skills: "all", invokeSkills: false, subagents: "off", maxSubagents: 3, mcpServers: [], enabled: true };
const defaults = Object.fromEntries(["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"].map((r) => [r, { ...base, name: r }])) as Record<AgentRoleId, AgentFields>;

const agent = (id: string, role: AgentRoleId, over: Partial<AgentView> = {}): AgentView => ({ ...defaults[role], id, role, hash: "h", overridden: [], ...over });

describe("Rollen und Gruppenart", () => {
  it("feste Reihenfolge, Gruppenart und Pflicht", () => {
    const groups = roleGroups([agent("r2", "reviewer"), agent("p", "planner"), agent("r1", "reviewer")]);
    expect(groups.map((g) => g.role)).toEqual(["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"]);
    expect(groupKind("reviewer")).toBe("parallel");
    expect(groupKind("plan-critic")).toBe("parallel");
    expect(groupKind("implementer")).toBe("fallback");
    expect(groupKind("learner")).toBe("fallback");
    expect(groupKind("planner")).toBe("parallel");
    expect(groups.find((g) => g.role === "planner")?.required).toBe(true);
    expect(groups.find((g) => g.role === "reviewer")?.required).toBe(false);
    // Reihenfolge innerhalb der Rolle bleibt die der Liste
    expect(groups.find((g) => g.role === "reviewer")?.agents.map((a) => a.id)).toEqual(["r2", "r1"]);
  });

  it("zählt aktive Agenten", () => {
    const g = roleGroups([agent("a", "reviewer"), agent("b", "reviewer", { enabled: false })]).find((x) => x.role === "reviewer");
    expect(g?.active).toBe(1);
  });
});

describe("Reihenfolge ändern", () => {
  const list = [agent("p", "planner"), agent("r1", "reviewer"), agent("i", "implementer"), agent("r2", "reviewer", { overridden: ["focus"], focus: "Sicherheit" })];

  it("tauscht innerhalb der Rolle und überspringt andere Rollen; schreibt die Gesamtliste", () => {
    const next = moveAgent(list, "r2", "up");
    expect(next?.map((e) => e.id)).toEqual(["p", "r2", "i", "r1"]);
    // überschriebene Felder bleiben erhalten, geerbte werden nicht mitgeschrieben
    expect(next?.find((e) => e.id === "r2")).toEqual({ id: "r2", role: "reviewer", focus: "Sicherheit" });
    expect(next?.find((e) => e.id === "r1")).toEqual({ id: "r1", role: "reviewer" });
  });

  it("ganz oben/unten und unbekannt gibt es nicht", () => {
    expect(moveAgent(list, "r1", "up")).toBeUndefined();
    expect(moveAgent(list, "r2", "down")).toBeUndefined();
    expect(moveAgent(list, "x", "up")).toBeUndefined();
    expect(moveAgent(list, "p", "down")).toBeUndefined();
  });

  it("an/aus: gleich dem Standard heißt keine Überschreibung", () => {
    const off = setEnabled(list, "r1", false, defaults);
    expect(off.find((e) => e.id === "r1")).toEqual({ id: "r1", role: "reviewer", enabled: false });
    const again = setEnabled([agent("r1", "reviewer", { enabled: false, overridden: ["enabled"] })], "r1", true, defaults);
    expect(again[0]).toEqual({ id: "r1", role: "reviewer" });
  });
});

describe("angepasst / Standard", () => {
  it("angepasst, sobald ein Feld überschrieben ist", () => {
    expect(isCustomized(agent("a", "planner"))).toBe(false);
    expect(isCustomized(agent("a", "planner", { overridden: ["model"] }))).toBe(true);
  });
});

describe("Formular → Eintrag", () => {
  it("nur geänderte Felder; gleich dem Standard entfällt", () => {
    const entry = entryFromForm({ id: "p", role: "planner", defaults: defaults.planner, values: { name: "planner", model: "claude-opus", effort: "high", focus: "" } });
    expect(entry).toEqual({ id: "p", role: "planner", model: "claude-opus", effort: "high" });
  });

  it("Feld, das nicht im Formular stand, behält seine Überschreibung", () => {
    const current = agent("p", "planner", { overridden: ["prompt"], prompt: "Plane klein." });
    const entry = entryFromForm({ id: "p", role: "planner", defaults: defaults.planner, values: { model: "x" }, current });
    expect(entry).toEqual({ id: "p", role: "planner", model: "x", prompt: "Plane klein." });
  });

  it("vom Plugin nicht unterstützte Felder fallen weg", () => {
    const entry = entryFromForm({ id: "p", role: "planner", defaults: defaults.planner, values: { subagents: "on", maxSubagents: 5, skills: "a" }, unsupported: ["subagents", "maxSubagents"] });
    expect(entry).toEqual({ id: "p", role: "planner", skills: "a" });
  });

  it("liest das Formular: Schalter fehlen = aus, nur gerenderte Felder", () => {
    const form: Record<string, string> = { fields: "name,model,invokeSkills,subagents,maxSubagents,skills,enabled", name: " Neu ", model: "m", maxSubagents: "4", skills: "a,\n b", subagents: "on" };
    const values = valuesFromForm((k) => form[k] ?? null);
    expect(values).toEqual({ name: "Neu", model: "m", invokeSkills: false, subagents: "on", maxSubagents: 4, skills: "a, b", enabled: false });
    expect("effort" in values).toBe(false);
  });
});

describe("Subagents je Rolle und Fähigkeit", () => {
  it.each(["planner", "plan-critic", "reviewer"] as const)("%s: sichtbar mit Fähigkeit", (role) => {
    const vis = fieldVisibility({ subagents: true }, role);
    expect(visibleFields(vis)).toEqual(expect.arrayContaining(["subagents", "maxSubagents"]));
    expect(vis.subagentsRoleBlocked).toBe(false);
  });
  it.each(["implementer", "answerer", "ci-fixer", "conflict-resolver", "learner"] as const)("%s: ausgeblendet, Hinweis", (role) => {
    const vis = fieldVisibility({ subagents: true }, role);
    expect(visibleFields(vis)).not.toContain("subagents");
    expect(visibleFields(vis)).not.toContain("maxSubagents");
    expect(vis.subagentsRoleBlocked).toBe(true);
  });
  it("ohne Fähigkeit nie sichtbar und kein Rollenhinweis", () => {
    for (const caps of [{ subagents: false }, {}, undefined]) {
      const vis = fieldVisibility(caps, "planner");
      expect(vis.subagents).toBe(false);
      expect(vis.subagentsRoleBlocked).toBe(false);
      expect(fieldVisibility(caps, "implementer").subagentsRoleBlocked).toBe(false);
    }
  });
  it("prüft maxSubagents 1 bis 4 wie der Server", () => {
    const check = (n: number) => validateAgentForm({ name: "x", maxSubagents: n }, { role: "planner", otherActive: 0 }).maxSubagents;
    for (const n of [1, 4]) expect(check(n)).toBeUndefined();
    for (const n of [0, 5, 8, 1.5, Number.NaN]) expect(check(n)).toBe("maxSubagents");
  });
  it("subagents on bei unerlaubter Rolle ist ein Fehler", () => {
    expect(validateAgentForm({ name: "x", subagents: "on" }, { role: "implementer", otherActive: 0 }).subagents).toBe("subagentsRole");
    expect(validateAgentForm({ name: "x", subagents: "off" }, { role: "implementer", otherActive: 0 }).subagents).toBeUndefined();
    expect(validateAgentForm({ name: "x", subagents: "on" }, { role: "reviewer", otherActive: 0 }).subagents).toBeUndefined();
  });
  it("entryFromForm setzt ein altes on bei unerlaubter Rolle auf off (Eintrag ohne Überschreibung)", () => {
    const current = { ...base, id: "i", role: "implementer", hash: "h", subagents: "on", overridden: ["subagents"] } as unknown as AgentView;
    const entry = entryFromForm({ id: "i", role: "implementer", defaults: base, values: {}, current, unsupported: ["subagents", "maxSubagents"] });
    expect(entry).toEqual({ id: "i", role: "implementer" });
    const other = entryFromForm({ id: "i", role: "implementer", defaults: { ...base, subagents: "on" }, values: {}, current, unsupported: [] });
    expect(other.subagents).toBe("off");
  });
});

describe("Sichtbarkeit nach capabilities", () => {
  it("ohne Angaben ist alles sichtbar, nur Subagents nicht (fail closed)", () => {
    const vis = fieldVisibility(undefined);
    expect(visibleFields(vis)).toEqual(["name", "plugin", "model", "effort", "focus", "prompt", "skills", "invokeSkills", "mcpServers", "enabled"]);
    expect(visibleFields(fieldVisibility({}, "planner"))).not.toContain("subagents");
    expect(visibleFields(fieldVisibility({ subagents: true }))).toEqual(["name", "plugin", "model", "effort", "focus", "prompt", "skills", "invokeSkills", "subagents", "maxSubagents", "mcpServers", "enabled"]);
    expect(vis.efforts).toEqual(["low", "medium", "high"]);
  });

  it("kein Subagents-Schalter, keine Skills, Aufwand eingeschränkt", () => {
    const vis = fieldVisibility({ subagents: false, skills: false, efforts: ["low", "high"] });
    const fields = visibleFields(vis);
    expect(fields).not.toContain("subagents");
    expect(fields).not.toContain("maxSubagents");
    expect(fields).not.toContain("skills");
    expect(fields).not.toContain("invokeSkills");
    expect(vis.efforts).toEqual(["low", "high"]);
    expect(fields).toContain("effort");
  });

  it("ohne Aufwandsstufen und Modelle verschwinden die Felder", () => {
    const fields = visibleFields(fieldVisibility({ efforts: [], models: [] }));
    expect(fields).not.toContain("effort");
    expect(fields).not.toContain("model");
  });

  it("findet das Plugin über Kurznamen und Paketnamen", () => {
    const plugins = [
      { name: "@quine/plugin-agent-claude-code", extensionPoint: "agent", status: "loaded" as const, capabilities: { subagents: false } },
      { name: "@quine/plugin-scm-fake", extensionPoint: "scm", status: "loaded" as const },
    ];
    expect(capabilitiesOf(plugins, "claude-code")).toEqual({ subagents: false });
    expect(capabilitiesOf(plugins, "andere")).toBeUndefined();
    expect(agentPluginNames(plugins, ["claude-code", "x"])).toEqual(["claude-code", "x"]);
  });
});

describe("Skills: Quelle und Verfügbarkeit", () => {
  const check = { available: ["a"], missing: ["b"], known: true };

  it("Liste: verfügbar, fehlend, Quelle aus dem Repo", () => {
    const sum = skillsSummary("a, b", check, ["a"]);
    expect(sum.mode).toBe("list");
    expect(sum.entries).toEqual([
      { raw: "a", name: "a", source: "repo", status: "available" },
      { raw: "b", name: "b", source: "unknown", status: "missing" },
    ]);
    expect(sum.unchecked).toBe(false);
  });

  it("noch nicht geprüft, wenn der Abgleich fehlt", () => {
    const sum = skillsSummary("a", { available: [], missing: [], known: false }, []);
    expect(sum.entries[0]?.status).toBe("unknown");
    expect(sum.unchecked).toBe(true);
    expect(skillsSummary("a", undefined).unchecked).toBe(true);
  });

  it("all zeigt die gefundenen Skills, none nichts; Präfixe geben die Quelle", () => {
    expect(skillsSummary("all", { available: ["x", "y"], missing: [], known: true }).found).toEqual(["x", "y"]);
    expect(skillsSummary("none", undefined)).toMatchObject({ mode: "none", entries: [], unchecked: false });
    const sum = skillsSummary("quine:egm, repo:a", check, ["a"]);
    expect(sum.entries.map((e) => [e.name, e.source, e.status])).toEqual([
      ["egm", "quine", "unknown"],
      ["a", "repo", "unknown"],
    ]);
  });
});

describe("Prüfung des Formulars", () => {
  it("Schwerpunkt ist Pflicht bei mehreren aktiven parallelen Agenten", () => {
    expect(focusRequired("reviewer", 1)).toBe(true);
    expect(focusRequired("reviewer", 0)).toBe(false);
    expect(focusRequired("implementer", 3)).toBe(false);
    expect(validateAgentForm({ name: "R", focus: "" }, { role: "reviewer", otherActive: 1 }).focus).toBe("focusRequired");
    expect(validateAgentForm({ name: "R", focus: "Sicherheit" }, { role: "reviewer", otherActive: 1 }).focus).toBeUndefined();
    expect(validateAgentForm({ name: "R", focus: "" }, { role: "reviewer", otherActive: 1, id: undefined }).focus).toBe("focusRequired");
    // ein ausgeschalteter Agent braucht keinen
    expect(validateAgentForm({ name: "R", focus: "", enabled: false }, { role: "reviewer", otherActive: 1 }).focus).toBeUndefined();
    expect(validateAgentForm({ name: "D", focus: "" }, { role: "implementer", otherActive: 2 })).toEqual({});
  });

  it("Kennung, Name, Längen und Grenze je Rolle", () => {
    expect(validateAgentForm({ name: "x" }, { role: "planner", otherActive: 0, id: "Gross" }).id).toBe("idPattern");
    expect(validateAgentForm({ name: "x" }, { role: "planner", otherActive: 0, id: "a", takenIds: ["a"] }).id).toBe("idTaken");
    expect(validateAgentForm({ name: "" }, { role: "planner", otherActive: 0 }).name).toBe("name");
    expect(validateAgentForm({ name: "x", prompt: "a".repeat(8001) }, { role: "planner", otherActive: 0 }).prompt).toBe("promptLength");
    expect(validateAgentForm({ name: "x", maxSubagents: 9 }, { role: "planner", otherActive: 0 }).maxSubagents).toBe("maxSubagents");
    expect(validateAgentForm({ name: "x", maxSubagents: 5 }, { role: "planner", otherActive: 0 }).maxSubagents).toBe("maxSubagents");
    expect(validateAgentForm({ name: "x", focus: "s" }, { role: "reviewer", otherActive: 5 }).enabled).toBe("tooMany");
  });

  it("schlägt Kennungen vor", () => {
    expect(suggestId("Sicherheits-Prüfer", "reviewer", [])).toBe("sicherheits-pr-fer");
    expect(suggestId("", "reviewer", [])).toBe("reviewer");
    expect(suggestId("Reviewer", "reviewer", ["reviewer", "reviewer-2"])).toBe("reviewer-3");
  });
});

describe("Kosten und alte Einstellungen", () => {
  it("Kosten nur mit Daten", () => {
    expect(hasUsage(agent("a", "planner"))).toBe(false);
    expect(hasUsage(agent("a", "planner", { usage: {} }))).toBe(false);
    expect(hasUsage(agent("a", "planner", { usage: { costUsd: 1.2 } }))).toBe(true);
  });

  it("alte Einstellungen je Rolle werden ausgeblendet, skills.paths, skills.<rolle>.invoke und andere bleiben", () => {
    for (const key of ["agent.model.planner", "agent.effort.reviewer", "prompts.plan-critic", "skills.implementer"]) expect(isLegacyAgentSetting(key)).toBe(true);
    for (const key of ["skills.paths", "agent.timeoutMs", "agent.maxTimeoutMs", "planning.critics"]) expect(isLegacyAgentSetting(key)).toBe(false);
    for (const key of ["skills.planner.invoke", "skills.plan-critic.invoke", "skills.implementer.invoke", "skills.reviewer.invoke"]) expect(isLegacyAgentSetting(key)).toBe(false);
    for (const key of ["skills.planner", "skills.reviewer", "skills.planner.invokeX", "skills.invoke"]) expect(isLegacyAgentSetting(key)).toBe(true);
    expect(withoutLegacyAgentSettings([{ key: "skills.reviewer" }, { key: "skills.reviewer.invoke" }]).map((x) => x.key)).toEqual(["skills.reviewer.invoke"]);
    expect(withoutLegacyAgentSettings([{ key: "prompts.planner" }, { key: "skills.paths" }]).map((x) => x.key)).toEqual(["skills.paths"]);
  });

  it("entriesOf lässt die Liste unverändert, nur Überschreibungen", () => {
    expect(entriesOf([agent("a", "planner", { overridden: ["model"], model: "m" }), agent("b", "reviewer")])).toEqual([{ id: "a", role: "planner", model: "m" }, { id: "b", role: "reviewer" }]);
  });
});

describe("historyLine (Verlauf eines Agenten)", () => {
  const e = (over: Partial<AgentHistoryEntry>): AgentHistoryEntry => ({ action: "set", by: "Ada", byId: "u1", at: "2026-12-11T14:03:00.000Z", ...over });

  it("neuer Eintrag: Feld, alt → neu", () => {
    const line = historyLine(e({ field: "prompt", old: "alt…", new: "neu…" }), ctxDe);
    expect(line).toContain("Ada");
    expect(line).toContain("Zusatz-Prompt: „alt…“ → „neu…“");
    expect(historyLine(e({ field: "prompt", old: "a", new: "b" }), ctxEn)).toContain("Additional prompt: “a” → “b”");
  });
  it("leere Werte heißen leer, fehlende Werte nicht angezeigt", () => {
    expect(historyLine(e({ field: "focus", old: "", new: "x" }), ctxDe)).toContain("leer → „x“");
    expect(historyLine(e({ field: "focus", old: "a", new: "" }), ctxEn)).toContain("“a” → empty");
    expect(historyLine(e({ field: "prompt", length: 40 }), ctxDe)).toContain("nicht angezeigt → nicht angezeigt");
  });
  it("Zurücksetzen nennt den alten Wert", () => {
    expect(historyLine(e({ action: "reset", field: "model", old: "opus" }), ctxDe)).toContain("zurück auf Standard (war: „opus“)");
  });
  it("alte Einträge ohne Feld: nur Länge bzw. entfernt", () => {
    expect(historyLine(e({ length: 123 }), ctxDe)).toContain("geändert (Prompt, 123 Zeichen)");
    expect(historyLine(e({ action: "reset" }), ctxEn)).toContain("removed or reset");
    expect(historyLine(e({}), ctxDe)).toContain("geändert");
  });
});

describe("Planer als parallele Rolle (Varianten, Entscheidung 0036 C)", () => {
  it("Schwerpunkt ist Pflicht, sobald es mehrere aktive Planer gibt", () => {
    expect(focusRequired("planner", 0)).toBe(false);
    expect(focusRequired("planner", 1)).toBe(true);
  });
});

describe("Agentenauswahl: gemini nur mit eingeschalteter Einstellung (Entscheidung 0046, Baustein B)", () => {
  const plugins = ["claude-code", "codex", "gemini"].map((n) => ({ name: `@quine/plugin-agent-${n}`, extensionPoint: "agent", status: "loaded" as const }));
  const view = (ui: boolean | null) => ({ global: { "agents.gemini.enabled": { ui, default: false } } });

  it("Standard und ausgeschaltet: gemini wird nicht angeboten", () => {
    expect(disabledAgentPlugins(view(null))).toEqual(["gemini"]);
    expect(disabledAgentPlugins(view(false))).toEqual(["gemini"]);
    expect(disabledAgentPlugins(undefined)).toEqual(["gemini"]);
    expect(agentPluginNames(plugins, [], disabledAgentPlugins(view(null)))).toEqual(["claude-code", "codex"]);
  });

  it("eingeschaltet: gemini wird angeboten", () => {
    expect(disabledAgentPlugins(view(true))).toEqual([]);
    expect(agentPluginNames(plugins, [], disabledAgentPlugins(view(true)))).toEqual(["claude-code", "codex", "gemini"]);
  });

  it("bestehende Auswahl bleibt sichtbar, auch wenn ausgeschaltet", () => {
    expect(agentPluginNames(plugins, ["gemini"], ["gemini"])).toEqual(["claude-code", "codex", "gemini"]);
  });
});
