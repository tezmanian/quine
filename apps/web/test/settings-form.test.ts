import { describe, expect, it } from "vitest";
import { BOOL_STATE_LABELS, ariaCheckedOf, hiddenBoolValue, nextBoolState, toBoolState, canReset, sourceChip, describeOrigin, describeProjectOrigin, fieldFromDef, fieldOf, formatValue, inputValue, parseInput, validateRepoPath, patchFromForm, resetPatch, sectionsFor, timeoutWarning, toDisplay } from "@/lib/settings-form";
import { globalRows, projectRows, projectSections, ticketSource, workerRows } from "@/lib/settings-page";
import type { ProjectSettingEntry, SettingDef, SettingsView } from "@/lib/types";

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

/** Das Register des Servers (`GET /api/settings`), wie es heute aussieht */
export const REGISTRY: SettingDef[] = [
  { key: "worker.concurrency", scope: "global", type: "int", min: 1, max: 8, default: 1, label: "Gleichzeitige Jobs je Worker", description: "Gilt sofort.", unit: "count", section: "worker" },
  { key: "agent.timeoutMs", scope: "global", type: "int", min: 60_000, default: 7_200_000, label: "Zeitlimit eines Agent-Laufs", description: "Zählt ab dem Start.", unit: "minutes", section: "worker" },
  { key: "snapshot.intervalMs", scope: "both", type: "int", min: 0, default: 600_000, label: "Abstand der Zwischensicherung", description: "Sichert alle so viele Sekunden.", unit: "seconds", section: "snapshot", zeroMeansOff: true },
];
const SECTIONS = [
  { id: "worker", title: "Worker und Agent", description: "Gilt für alle Worker." },
  { id: "snapshot", title: "Sicherung", description: "Zwischenstände sichern." },
];
const field = (key: string) => fieldOf(REGISTRY, key)!;

const view = (over: Partial<SettingsView> = {}): SettingsView => ({
  global: {
    "worker.concurrency": { ui: null, default: 1 },
    "agent.timeoutMs": { ui: null, default: 7_200_000 },
    "snapshot.intervalMs": { ui: null, default: 600_000 },
  },
  projects: {},
  workers: [],
  registry: REGISTRY,
  sections: SECTIONS,
  ...over,
});
const report = (over: Record<string, unknown> = {}) => ({
  workerId: "w",
  jobs: [] as { jobId: string; runId: string; taskId: string; kind: string; startedAt: string }[],
  reachable: true,
  reportedAt: "2026-12-07T10:00:00Z",
  effective: { "worker.concurrency": { value: 3, source: "env" as const }, "agent.timeoutMs": { value: 5_400_000, source: "file" as const }, "agent.maxTimeoutMs": 14_400_000 },
  ...over,
});

describe("Aufbau der Seiten aus dem Register", () => {
  it("globale Seite: „Worker und Agent“ und „Sicherung“, Grenzen in der Einheit der Eingabe", () => {
    const sections = sectionsFor(view(), "global");
    expect(sections.map((s) => s.title)).toEqual(["Worker und Agent", "Sicherung"]);
    expect(sections.flatMap((s) => s.fields.map((f) => f.key))).toEqual(["worker.concurrency", "agent.timeoutMs", "snapshot.intervalMs"]);
    expect(field("agent.timeoutMs")).toMatchObject({ unit: "minutes", min: 1 });
    expect(field("worker.concurrency")).toMatchObject({ min: 1, max: 8 });
    expect(field("snapshot.intervalMs")).toMatchObject({ perProject: true, global: true, zeroMeansOff: true, min: 0 });
  });

  it("Projektseite: nur Einträge mit Bereich project; leere Abschnitte entfallen", () => {
    const sections = sectionsFor(view(), "project");
    expect(sections.map((s) => s.id)).toEqual(["snapshot"]);
  });

  it("eine neue Einstellung erscheint allein durch den Registereintrag (auch in einem unbekannten Abschnitt)", () => {
    const extra: SettingDef = { key: "test.budget", scope: "project", type: "int", min: 0, max: 600_000, default: 300_000, label: "Budget", description: "d", unit: "minutes", section: "neu" };
    const v = view({ registry: [...REGISTRY, extra] });
    expect(sectionsFor(v, "global").flatMap((s) => s.fields.map((f) => f.key))).not.toContain("test.budget");
    const project = sectionsFor(v, "project");
    expect(project.map((s) => s.id)).toEqual(["snapshot", "neu"]);
    expect(project[1]?.fields[0]).toMatchObject({ key: "test.budget", unit: "minutes", min: 0, max: 10 });
    // Prüfung und Umrechnung ohne weiteren Code
    const f = fieldOf(v.registry, "test.budget", "project")!;
    expect(parseInput(f, "0,1")).toEqual({ ok: true, value: 6000 });
    expect(parseInput(f, "11").ok).toBe(false);
    expect(patchFromForm(form({ "test.budget": "0,1" }), v.registry, "project").patch).toEqual({ "test.budget": 6000 });
  });
});

describe("parseInput", () => {
  it("rechnet Minuten und Sekunden in Millisekunden um", () => {
    expect(parseInput(field("agent.timeoutMs"), "120")).toEqual({ ok: true, value: 7_200_000 });
    expect(parseInput(field("agent.timeoutMs"), " 1,5 ")).toEqual({ ok: true, value: 90_000 });
    expect(parseInput(field("snapshot.intervalMs"), "600")).toEqual({ ok: true, value: 600_000 });
    expect(parseInput(field("snapshot.intervalMs"), "0")).toEqual({ ok: true, value: 0 });
    expect(parseInput(field("worker.concurrency"), "4")).toEqual({ ok: true, value: 4 });
  });

  it("leer heißt: nicht setzen (null)", () => {
    expect(parseInput(field("agent.timeoutMs"), "  ")).toEqual({ ok: true, value: null });
  });

  it.each([
    ["worker.concurrency", "0", "mindestens 1"],
    ["worker.concurrency", "9", "höchstens 8"],
    ["worker.concurrency", "1,5", "ganze Zahl"],
    ["agent.timeoutMs", "0,5", "mindestens 1 Minuten"],
    ["agent.timeoutMs", "-3", "Bitte eine Zahl"],
    ["agent.timeoutMs", "abc", "Bitte eine Zahl"],
    ["snapshot.intervalMs", "1e3", "Bitte eine Zahl"],
  ])("lehnt %s=%s ab", (key, input, text) => {
    const r = parseInput(field(key), input);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toContain(text);
  });
});

describe("Anzeige", () => {
  it("toDisplay/formatValue", () => {
    expect(toDisplay(field("agent.timeoutMs"), 7_200_000)).toBe("120");
    expect(toDisplay(field("agent.timeoutMs"), 90_000)).toBe("1,5");
    expect(formatValue(field("agent.timeoutMs"), 7_200_000)).toBe("120 Minuten");
    expect(formatValue(field("snapshot.intervalMs"), 0)).toBe("aus");
    expect(formatValue(field("snapshot.intervalMs"), 600_000)).toBe("600 Sekunden");
    expect(formatValue(field("worker.concurrency"), 3)).toBe("3");
  });
});

describe("patchFromForm", () => {
  it("globale Werte und Zurücksetzen durch leere Felder", () => {
    const { patch, errors } = patchFromForm(form({ "worker.concurrency": "2", "agent.timeoutMs": "", "snapshot.intervalMs": "300" }), REGISTRY);
    expect(errors).toEqual({});
    expect(patch).toEqual({ "worker.concurrency": 2, "agent.timeoutMs": null, "snapshot.intervalMs": 300_000 });
  });

  it("Projektbereich: nur Einstellungen mit Bereich project; Projektfelder und Unbekanntes bleiben weg", () => {
    const { patch, errors } = patchFromForm(form({ "snapshot.intervalMs": "0", "worker.concurrency": "2", name: "x", gibtsnicht: "1" }), REGISTRY, "project");
    expect(errors).toEqual({});
    expect(patch).toEqual({ "snapshot.intervalMs": 0 });
  });

  it("meldet Fehler je Feld und lässt unbekannte Felder weg", () => {
    const { patch, errors } = patchFromForm(form({ "worker.concurrency": "x", "agent.timeoutMs": "30", gibtsnicht: "1" }), REGISTRY);
    expect(Object.keys(errors)).toEqual(["worker.concurrency"]);
    expect(patch).toEqual({ "agent.timeoutMs": 1_800_000 });
  });
});

describe("resetPatch", () => {
  it("setzt einen Wert auf null", () => {
    expect(resetPatch(REGISTRY, "agent.timeoutMs")).toEqual({ "agent.timeoutMs": null });
    expect(resetPatch(REGISTRY, "snapshot.intervalMs", "project")).toEqual({ "snapshot.intervalMs": null });
  });
  it("unbekannter Schlüssel oder falscher Bereich: undefined", () => {
    expect(resetPatch(REGISTRY, "gibtsnicht")).toBeUndefined();
    expect(resetPatch(REGISTRY, "agent.timeoutMs", "project")).toBeUndefined();
  });
});

describe("workerRows", () => {
  it("leer: keine Zeilen", () => {
    expect(workerRows(view())).toEqual([]);
  });
  it("sortiert jüngste zuerst, bei Gleichstand nach Kennung", () => {
    const rows = workerRows(
      view({ workers: [report({ workerId: "b" }), report({ workerId: "a" }), report({ workerId: "neu", reportedAt: "2026-12-07T11:00:00Z" })] }),
    );
    expect(rows.map((r) => r.workerId)).toEqual(["neu", "a", "b"]);
  });
  it("Status als Text und Quelle je Wert", () => {
    const [ok, tot] = workerRows(view({ workers: [report({ workerId: "ok" }), report({ workerId: "tot", reachable: false })] }));
    expect(ok?.status).toBe("erreichbar");
    expect(tot?.status).toBe("nicht erreichbar");
    expect(ok?.values.map((v) => v.text)).toEqual(["3 (Umgebung des Workers)", "90 Minuten (worker-plugins.json)"]);
    expect(ok?.reportedAt).toBe(new Date("2026-12-07T10:00:00Z").toLocaleString("de-DE"));
  });
  it("laufende Jobs verlinken auf die Aufgabe", () => {
    const job = { jobId: "j1", runId: "r1", taskId: "t1", kind: "build", startedAt: "2026-12-07T10:00:00Z" };
    const [row] = workerRows(view({ workers: [report({ jobs: [job] })] }));
    expect(row?.jobs).toEqual([{ jobId: "j1", taskId: "t1", kind: "build", href: "/tasks/t1", startedAt: new Date(job.startedAt).toLocaleString("de-DE") }]);
  });
});

describe("describeOrigin", () => {
  it("UI-Wert zuerst", () => {
    const v = view({ global: { ...view().global, "agent.timeoutMs": { ui: 3_600_000, default: 7_200_000 } }, workers: [report()] });
    expect(describeOrigin(field("agent.timeoutMs"), v)).toEqual({ kind: "ui", text: "in der UI gesetzt: 60 Minuten" });
  });
  it("sonst der wirksame Wert des Workers mit Quelle", () => {
    const v = view({ workers: [report()] });
    expect(describeOrigin(field("agent.timeoutMs"), v).text).toBe("wirksam beim Worker: 90 Minuten (worker-plugins.json)");
    expect(describeOrigin(field("worker.concurrency"), v).text).toBe("wirksam beim Worker: 3 (Umgebung des Workers)");
  });
  it("sonst: kein Worker gemeldet", () => {
    expect(describeOrigin(field("worker.concurrency"), view())).toMatchObject({ kind: "no-worker" });
    expect(describeOrigin(field("worker.concurrency"), view()).text).toContain("kein Worker gemeldet");
  });
  it("Sicherung ohne UI-Wert: Standard", () => {
    expect(describeOrigin(field("snapshot.intervalMs"), view())).toEqual({ kind: "default", text: "Standard: 600 Sekunden" });
  });
  it("ein nicht erreichbarer Worker gibt keine Werte vor", () => {
    const v = view({ workers: [report({ reachable: false })] });
    expect(describeOrigin(field("worker.concurrency"), v)).toMatchObject({ kind: "no-worker" });
    expect(timeoutWarning(v)).toBeUndefined();
  });
  it("nimmt die jüngste erreichbare Meldung", () => {
    const v = view({ workers: [report({ workerId: "tot", reachable: false, reportedAt: "2026-12-07T11:00:00Z", effective: { ...report().effective, "worker.concurrency": { value: 8, source: "env" } } }), report({ workerId: "ok" })] });
    expect(describeOrigin(field("worker.concurrency"), v).text).toContain("3 (Umgebung");
  });
  it("nimmt die jüngste Meldung", () => {
    const v = view({ workers: [report({ reportedAt: "2026-12-07T09:00:00Z" }), report({ workerId: "neu", effective: { ...report().effective, "worker.concurrency": { value: 6, source: "default" } } })] });
    expect(describeOrigin(field("worker.concurrency"), v).text).toContain("6 (Standard)");
  });
});

const entry = (over: Partial<ProjectSettingEntry>): ProjectSettingEntry => ({ ...REGISTRY[2]!, value: 600_000, source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Quelle je Projekt (Projekt > global > Worker > Standard)", () => {
  const f = field("snapshot.intervalMs");
  it("beschreibt jede Stufe", () => {
    expect(describeProjectOrigin(f, entry({ source: "project", value: 0, own: 0 }))).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: aus" });
    expect(describeProjectOrigin(f, entry({ source: "global", value: 300_000 }))).toEqual({ kind: "global", text: "wie global (in der UI gesetzt): 300 Sekunden" });
    expect(describeProjectOrigin(f, entry({ source: "worker", value: 60_000, workerSource: "env" }))).toEqual({ kind: "worker", text: "wirksam beim Worker: 60 Sekunden (Umgebung des Workers)" });
    expect(describeProjectOrigin(f, entry({}))).toEqual({ kind: "default", text: "Standard: 600 Sekunden" });
  });
});

describe("Zeilen der Seiten", () => {
  it("globale Seite: UI-Wert in der Einheit der Eingabe, Warnung nur am Zeitlimit", () => {
    const v = view({ global: { ...view().global, "agent.timeoutMs": { ui: 18_000_000, default: 7_200_000 } }, workers: [report()] });
    const [concurrency, timeout] = globalRows(v, "worker");
    expect(concurrency).toMatchObject({ key: "worker.concurrency", value: "", isSet: false, originKind: "worker", warning: undefined });
    expect(timeout).toMatchObject({ key: "agent.timeoutMs", value: "300", isSet: true, originKind: "ui" });
    expect(timeout?.warning).toContain("Obergrenze");
  });

  it("globale Seite zeigt keine Werte je Projekt: keine Zeile hat einen Projektbezug", () => {
    const rows = globalRows(view({ projects: { p1: { "snapshot.intervalMs": 0 } } }), "snapshot");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("p1");
  });

  it("Projektseite: Projektwert, sonst leer mit Quelle", () => {
    expect(projectRows([entry({ source: "project", value: 0, own: 0 })], "snapshot")[0]).toMatchObject({ value: "0", isSet: true, originKind: "project" });
    expect(projectRows([entry({ source: "global", value: 300_000 })], "snapshot")[0]).toMatchObject({ value: "", isSet: false, originKind: "global" });
    expect(projectRows([entry({})], "worker")).toEqual([]);
  });
});

describe("timeoutWarning", () => {
  const withMax = (ui: number | null) => view({ global: { ...view().global, "agent.timeoutMs": { ui, default: 7_200_000 } }, workers: [report()] });
  it("warnt, wenn das Zeitlimit über der Obergrenze des Plugins liegt", () => {
    expect(timeoutWarning(withMax(18_000_000))).toMatch(/Obergrenze des Agent-Plugins \(240 Minuten/);
  });
  it("keine Warnung darunter, ohne Worker oder ohne Obergrenze", () => {
    expect(timeoutWarning(withMax(3_600_000))).toBeUndefined();
    expect(timeoutWarning(view())).toBeUndefined();
    expect(timeoutWarning(view({ workers: [report({ effective: { ...report().effective, "agent.maxTimeoutMs": null } })] }))).toBeUndefined();
  });
});

// ---- Typ bool: deps.planEarly (Nachtrag zu Entscheidung 0020) ---------------------

const PLAN_EARLY: SettingDef = {
  key: "deps.planEarly",
  scope: "project",
  type: "bool",
  default: false,
  label: "Früh planen, bevor Abhängigkeiten erledigt sind",
  description: "Aus: erst planen, wenn alles gemergt ist.",
  section: "deps",
};
const WITH_BOOL = [...REGISTRY, PLAN_EARLY];
const boolField = fieldOf(WITH_BOOL, "deps.planEarly")!;
const planEntry = (over: Partial<ProjectSettingEntry> = {}): ProjectSettingEntry => ({ ...PLAN_EARLY, value: false, source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Typ bool", () => {
  it("fieldFromDef: Feld ohne Einheit und Grenzen", () => {
    const f = fieldFromDef(PLAN_EARLY);
    expect(f).toMatchObject({ type: "bool", key: "deps.planEarly", perProject: true, global: false });
    expect(f).not.toHaveProperty("unit");
    expect(f).not.toHaveProperty("min");
    expect(f).not.toHaveProperty("max");
  });

  it("nextBoolState: nicht gesetzt → an → aus → nicht gesetzt", () => {
    expect(nextBoolState("")).toBe("true");
    expect(nextBoolState("true")).toBe("false");
    expect(nextBoolState("false")).toBe("");
  });

  it("Hidden-Wert, aria-checked und Beschriftung je Zustand", () => {
    expect(hiddenBoolValue("")).toBe("");
    expect(hiddenBoolValue("true")).toBe("true");
    expect(hiddenBoolValue("false")).toBe("false");
    expect(ariaCheckedOf("")).toBe("mixed");
    expect(ariaCheckedOf("true")).toBe("true");
    expect(ariaCheckedOf("false")).toBe("false");
    expect(Object.values(BOOL_STATE_LABELS)).toEqual(["Standard", "an", "aus"]);
  });

  it("toBoolState: Unbekanntes = nicht gesetzt; Hidden-Wert wird von parseInput gelesen", () => {
    expect(toBoolState("true")).toBe("true");
    expect(toBoolState("false")).toBe("false");
    expect(toBoolState("")).toBe("");
    expect(toBoolState("x")).toBe("");
    for (const state of ["", "true", "false"] as const) {
      const expected = state === "" ? null : state === "true";
      expect(parseInput(boolField, hiddenBoolValue(state))).toEqual({ ok: true, value: expected });
    }
  });

  it("parseInput: leer = null, an/true = true, aus/false = false, alles andere ein Fehler", () => {
    expect(parseInput(boolField, "")).toEqual({ ok: true, value: null });
    for (const on of ["true", "an", "on", "AN"]) expect(parseInput(boolField, on)).toEqual({ ok: true, value: true });
    for (const off of ["false", "aus", "off", "0"]) expect(parseInput(boolField, off)).toEqual({ ok: true, value: false });
    const bad = parseInput(boolField, "vielleicht");
    expect(bad.ok).toBe(false);
    expect(bad.ok ? "" : bad.error).toContain("an");
  });

  it("patchFromForm: im Projektbereich; im globalen Bereich nicht (nur je Projekt)", () => {
    const f = form({ "deps.planEarly": "true", "snapshot.intervalMs": "0" });
    expect(patchFromForm(f, WITH_BOOL, "project")).toEqual({ patch: { "deps.planEarly": true, "snapshot.intervalMs": 0 }, errors: {} });
    expect(patchFromForm(form({ "deps.planEarly": "false" }), WITH_BOOL, "project").patch).toEqual({ "deps.planEarly": false });
    expect(patchFromForm(form({ "deps.planEarly": "" }), WITH_BOOL, "project").patch).toEqual({ "deps.planEarly": null });
    expect(patchFromForm(f, WITH_BOOL, "global").patch).toEqual({ "snapshot.intervalMs": 0 }); // deps.planEarly fehlt: nur je Projekt
    expect(Object.keys(patchFromForm(form({ "deps.planEarly": "x" }), WITH_BOOL, "project").errors)).toEqual(["deps.planEarly"]);
  });

  it("resetPatch setzt auf null", () => {
    expect(resetPatch(WITH_BOOL, "deps.planEarly", "project")).toEqual({ "deps.planEarly": null });
    expect(resetPatch(WITH_BOOL, "deps.planEarly", "global")).toBeUndefined();
  });

  it("formatValue: an/aus; Herkunftstext je Projekt", () => {
    expect(formatValue(boolField, true)).toBe("an");
    expect(formatValue(boolField, false)).toBe("aus");
    expect(describeProjectOrigin(boolField, planEntry({ source: "project", value: true, own: true }))).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: an" });
    expect(describeProjectOrigin(boolField, planEntry())).toEqual({ kind: "default", text: "Standard: aus" });
  });

  it("projectRows: Wert der Auswahl (true/false), leer = nicht gesetzt; Abschnitt „Abhängigkeiten“ nur auf der Projektseite", () => {
    expect(projectRows([planEntry({ source: "project", value: true, own: true })], "deps")[0]).toMatchObject({ type: "bool", value: "true", isSet: true, originKind: "project" });
    expect(projectRows([planEntry({ source: "project", value: false, own: false })], "deps")[0]).toMatchObject({ value: "false", isSet: true });
    expect(projectRows([planEntry()], "deps")[0]).toMatchObject({ value: "", isSet: false, originKind: "default", origin: "Standard: aus" });
    const v = view({ registry: WITH_BOOL, sections: [...SECTIONS, { id: "deps", title: "Abhängigkeiten", description: "Wann geplant wird." }] });
    expect(sectionsFor(v, "project").map((s) => s.id)).toContain("deps");
    expect(sectionsFor(v, "global").map((s) => s.id)).not.toContain("deps");
    expect(globalRows(v, "deps")).toEqual([]);
  });
});

// ---- Typ string: decisions.path (Entscheidung 0021, Baustein B) -------------------

const DECISIONS_PATH: SettingDef = {
  key: "decisions.path",
  scope: "project",
  type: "string",
  default: "docs/decisions",
  maxLength: 200,
  format: "repo-path",
  label: "Ordner der Entscheidungen",
  description: "Relativer Pfad im Repo.",
  section: "decisions",
};
const DECISIONS_RECORD: SettingDef = { key: "decisions.record", scope: "project", type: "bool", default: false, label: "Festhalten", description: "Aus/an.", section: "decisions" };
const WITH_TEXT = [...REGISTRY, DECISIONS_RECORD, DECISIONS_PATH];
const textField = fieldOf(WITH_TEXT, "decisions.path")!;
const pathEntry = (over: Partial<ProjectSettingEntry> = {}): ProjectSettingEntry => ({ ...DECISIONS_PATH, value: "docs/decisions", source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Typ string", () => {
  it("fieldFromDef: Textfeld mit Grenze und Format", () => {
    expect(textField).toMatchObject({ type: "string", maxLength: 200, format: "repo-path", perProject: true, global: false });
  });

  it("Abschnitt „Entscheidungen“ nur für den Bereich project", () => {
    const v = view({ registry: WITH_TEXT, sections: [...SECTIONS, { id: "decisions", title: "Entscheidungen", description: "Festhalten." }] });
    expect(sectionsFor(v, "project").find((s) => s.id === "decisions")?.fields.map((f) => f.key)).toEqual(["decisions.record", "decisions.path"]);
    expect(sectionsFor(v, "global").map((s) => s.id)).not.toContain("decisions");
  });

  it("parseInput: leer = null, gültig, ungültig mit Grund", () => {
    expect(parseInput(textField, "")).toEqual({ ok: true, value: null });
    expect(parseInput(textField, "   ")).toEqual({ ok: true, value: null });
    expect(parseInput(textField, "doc/entscheidungen-2")).toEqual({ ok: true, value: "doc/entscheidungen-2" });
    expect(parseInput(textField, "a,b")).toMatchObject({ ok: false });
    for (const bad of ["/abs", "../x", "a/../b", "a//b", "a\\b", ".git/x", ".quine", "a/", "a\u0000b", " a", "a b", "ä", "x".repeat(201)]) {
      const r = parseInput(textField, bad);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      expect(r.ok ? "" : r.error).toContain("Ordner der Entscheidungen");
    }
    expect(validateRepoPath("a/")).toContain("nicht mit /");
    expect(validateRepoPath("docs/decisions")).toBeNull();
  });

  it("patchFromForm mit Text- und Schalterfeld; Fehler je Feld", () => {
    expect(patchFromForm(form({ "decisions.record": "true", "decisions.path": "doc/x" }), WITH_TEXT, "project")).toEqual({ patch: { "decisions.record": true, "decisions.path": "doc/x" }, errors: {} });
    expect(patchFromForm(form({ "decisions.path": "" }), WITH_TEXT, "project").patch).toEqual({ "decisions.path": null });
    expect(Object.keys(patchFromForm(form({ "decisions.path": "../x" }), WITH_TEXT, "project").errors)).toEqual(["decisions.path"]);
    expect(patchFromForm(form({ "decisions.path": "doc/x" }), WITH_TEXT, "global").patch).toEqual({}); // nur je Projekt
    expect(resetPatch(WITH_TEXT, "decisions.path", "project")).toEqual({ "decisions.path": null });
  });

  it("formatValue/inputValue/describeProjectOrigin/projectRows", () => {
    expect(formatValue(textField, "docs/decisions")).toBe("docs/decisions");
    expect(inputValue(textField, "docs/decisions")).toBe("docs/decisions");
    expect(describeProjectOrigin(textField, { source: "project", value: "doc/x" })).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: doc/x" });
    expect(describeProjectOrigin(textField, { source: "default", value: "docs/decisions" }).text).toBe("Standard: docs/decisions");
    expect(projectRows([pathEntry()], "decisions")[0]).toMatchObject({ type: "string", value: "", isSet: false, originKind: "default" });
    expect(projectRows([pathEntry({ source: "project", value: "doc/x", own: "doc/x" })], "decisions")[0]).toMatchObject({ value: "doc/x", isSet: true, originKind: "project" });
  });
});

const PATTERNS: SettingDef = {
  key: "secrets.patterns",
  scope: "project",
  type: "choice",
  options: ["off", "warn", "block"],
  optionLabels: { off: "Aus", warn: "Warnen", block: "Blockieren" },
  default: "block",
  label: "Typische Secret-Muster in Änderungen",
  description: "Blockieren (Standard): kein Push.",
  section: "security",
};
const WITH_CHOICE = [...REGISTRY, PATTERNS];
const choiceField = fieldOf(WITH_CHOICE, "secrets.patterns")!;
const patternEntry = (over: Partial<ProjectSettingEntry> = {}): ProjectSettingEntry => ({ ...PATTERNS, value: "block", source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Typ choice (secrets.patterns)", () => {
  it("fieldFromDef: Auswahl mit „nicht gesetzt (Standard)“ vorn und den Optionen mit Beschriftung", () => {
    expect(choiceField).toMatchObject({ type: "choice", key: "secrets.patterns", perProject: true, global: false });
    expect(choiceField.type === "choice" ? choiceField.options : []).toEqual([
      { value: "", label: "nicht gesetzt (Standard)" },
      { value: "off", label: "Aus" },
      { value: "warn", label: "Warnen" },
      { value: "block", label: "Blockieren" },
    ]);
    expect(choiceField).not.toHaveProperty("unit");
  });

  it("parseInput: leer = null, eine Option gilt, alles andere ein Fehler", () => {
    expect(parseInput(choiceField, "")).toEqual({ ok: true, value: null });
    for (const option of ["off", "warn", "block"]) expect(parseInput(choiceField, option)).toEqual({ ok: true, value: option });
    for (const bad of ["an", "WARNX", "1"]) expect(parseInput(choiceField, bad).ok).toBe(false);
  });

  it("patchFromForm: nur im Projektbereich; resetPatch setzt auf null", () => {
    expect(patchFromForm(form({ "secrets.patterns": "warn" }), WITH_CHOICE, "project")).toEqual({ patch: { "secrets.patterns": "warn" }, errors: {} });
    expect(patchFromForm(form({ "secrets.patterns": "warn" }), WITH_CHOICE, "global").patch).toEqual({});
    expect(Object.keys(patchFromForm(form({ "secrets.patterns": "x" }), WITH_CHOICE, "project").errors)).toEqual(["secrets.patterns"]);
    expect(resetPatch(WITH_CHOICE, "secrets.patterns", "project")).toEqual({ "secrets.patterns": null });
  });

  it("formatValue und Herkunft: Beschriftung der Option", () => {
    expect(formatValue(choiceField, "warn")).toBe("Warnen");
    expect(describeProjectOrigin(choiceField, patternEntry())).toEqual({ kind: "default", text: "Standard: Blockieren" });
    expect(describeProjectOrigin(choiceField, patternEntry({ source: "project", value: "off", own: "off" }))).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: Aus" });
  });

  it("projectRows: Wert der Auswahl, Abschnitt „Sicherheit“ nur auf der Projektseite", () => {
    expect(projectRows([patternEntry({ source: "project", value: "warn", own: "warn" })], "security")[0]).toMatchObject({ type: "choice", value: "warn", isSet: true, originKind: "project" });
    expect(projectRows([patternEntry()], "security")[0]).toMatchObject({ value: "", isSet: false, origin: "Standard: Blockieren" });
    const v = view({ registry: WITH_CHOICE, sections: [...SECTIONS, { id: "security", title: "Sicherheit", description: "" }] });
    expect(sectionsFor(v, "project").map((s) => s.id)).toContain("security");
    expect(sectionsFor(v, "global").map((s) => s.id)).not.toContain("security");
  });
});

describe("Quelle → Chip", () => {
  it("Label und Farbgruppe", () => {
    expect(sourceChip("project")).toEqual({ label: "Projekt", tone: "blue" });
    expect(sourceChip("global")).toEqual({ label: "Global", tone: "gray" });
    expect(sourceChip("ui")).toEqual({ label: "Global", tone: "gray" });
    expect(sourceChip("worker")).toEqual({ label: "Worker", tone: "gray" });
    expect(sourceChip("default")).toEqual({ label: "Standard", tone: "gray" });
    expect(sourceChip("no-worker")).toEqual({ label: "unbekannt", tone: "gray" });
  });

  it("„Zurücksetzen“ nur bei Projektwert bzw. gesetztem UI-Wert", () => {
    expect(canReset("project")).toBe(true);
    expect(canReset("ui")).toBe(true);
    for (const kind of ["global", "worker", "default", "no-worker"] as const) expect(canReset(kind)).toBe(false);
  });
});

describe("Abschnitte der Projektseite", () => {
  it("ein Registerabschnitt „general“ geht in „Allgemein“ auf, die übrigen behalten die Reihenfolge", () => {
    expect(projectSections([{ id: "general" }, { id: "a" }, { id: "b" }])).toEqual({ general: true, others: [{ id: "a" }, { id: "b" }] });
    expect(projectSections([{ id: "a" }]).general).toBe(false);
  });

  it("Ticketquelle: Anzeigename des Plugins, sonst Name, ohne Tracker „keine Ticketquelle“", () => {
    const plugins = [{ name: "tracker-github", displayName: "GitHub Issues" }];
    expect(ticketSource({ trackerPlugin: "tracker-github", intakeLabel: "quine" }, plugins)).toBe("GitHub Issues · Label quine");
    expect(ticketSource({ trackerPlugin: "x", intakeLabel: "q" }, [])).toBe("x · Label q");
    expect(ticketSource({ trackerPlugin: null, intakeLabel: "q" }, plugins)).toBe("keine Ticketquelle");
  });
});
