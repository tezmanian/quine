import { describe, expect, it } from "vitest";
import { BOOL_STATE_KEYS, ariaCheckedOf, hiddenBoolValue, nextBoolState, toBoolState, canReset, sourceChip, describeOrigin, describeProjectOrigin, fieldFromDef, fieldOf, formatValue, inputValue, parseInput, validateRepoPath, patchFromForm, resetPatch, sectionsFor, timeoutWarning, toDisplay } from "@/lib/settings-form";
import { globalRows, projectRows, projectSections, ticketSource, workerRows } from "@/lib/settings-page";
import { ctxDe, ctxEn, tDe, tEn } from "./helpers/i18n";
import type { ProjectSettingEntry, SettingDef, SettingsView } from "@/lib/types";

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

/** Das Register des Servers (`GET /api/settings`), wie es heute aussieht */
export const REGISTRY: SettingDef[] = [
  // Allgemeine Zahl-Einstellung für die Prüfungen von Eingabe und Grenzen (die Kapazität je Worker ist keine globale Einstellung mehr)
  { key: "board.maxCards", scope: "global", type: "int", min: 1, max: 8, default: 1, label: "Höchstzahl Karten", description: "Gilt sofort.", unit: "count", section: "worker" },
  { key: "agent.timeoutMs", scope: "global", type: "int", min: 60_000, default: 7_200_000, label: "Zeitlimit eines Agent-Laufs", description: "Zählt ab dem Start.", unit: "minutes", section: "worker" },
  { key: "snapshot.intervalMs", scope: "both", type: "int", min: 0, default: 600_000, label: "Abstand der Zwischensicherung", description: "Sichert alle so viele Sekunden.", unit: "seconds", section: "snapshot", zeroMeansOff: true },
];
const SECTIONS = [
  { id: "worker", title: "Worker und Agent", description: "Gilt für alle Worker." },
  { id: "snapshot", title: "Sicherung", description: "Zwischenstände sichern." },
];
const field = (key: string) => fieldOf(REGISTRY, key, tDe)!;

const view = (over: Partial<SettingsView> = {}): SettingsView => ({
  global: {
    "board.maxCards": { ui: null, default: 1 },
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
    const sections = sectionsFor(view(), "global", tDe);
    expect(sections.map((s) => s.title)).toEqual(["Worker und Agent", "Sicherung"]);
    expect(sections.flatMap((s) => s.fields.map((f) => f.key))).toEqual(["board.maxCards", "agent.timeoutMs", "snapshot.intervalMs"]);
    expect(field("agent.timeoutMs")).toMatchObject({ unit: "minutes", min: 1 });
    expect(field("board.maxCards")).toMatchObject({ min: 1, max: 8 });
    expect(field("snapshot.intervalMs")).toMatchObject({ perProject: true, global: true, zeroMeansOff: true, min: 0 });
  });

  it("Projektseite: nur Einträge mit Bereich project; leere Abschnitte entfallen", () => {
    const sections = sectionsFor(view(), "project", tDe);
    expect(sections.map((s) => s.id)).toEqual(["snapshot"]);
  });

  it("eine neue Einstellung erscheint allein durch den Registereintrag (auch in einem unbekannten Abschnitt)", () => {
    const extra: SettingDef = { key: "test.budget", scope: "project", type: "int", min: 0, max: 600_000, default: 300_000, label: "Budget", description: "d", unit: "minutes", section: "neu" };
    const v = view({ registry: [...REGISTRY, extra] });
    expect(sectionsFor(v, "global", tDe).flatMap((s) => s.fields.map((f) => f.key))).not.toContain("test.budget");
    const project = sectionsFor(v, "project", tDe);
    expect(project.map((s) => s.id)).toEqual(["snapshot", "neu"]);
    expect(project[1]?.fields[0]).toMatchObject({ key: "test.budget", unit: "minutes", min: 0, max: 10 });
    // Prüfung und Umrechnung ohne weiteren Code
    const f = fieldOf(v.registry, "test.budget", tDe, "project")!;
    expect(parseInput(f, "0,1", tDe)).toEqual({ ok: true, value: 6000 });
    expect(parseInput(f, "11", tDe).ok).toBe(false);
    expect(patchFromForm(form({ "test.budget": "0,1" }), v.registry, tDe, "project").patch).toEqual({ "test.budget": 6000 });
  });
});

describe("parseInput", () => {
  it("rechnet Minuten und Sekunden in Millisekunden um", () => {
    expect(parseInput(field("agent.timeoutMs"), "120", tDe)).toEqual({ ok: true, value: 7_200_000 });
    expect(parseInput(field("agent.timeoutMs"), " 1,5 ", tDe)).toEqual({ ok: true, value: 90_000 });
    expect(parseInput(field("snapshot.intervalMs"), "600", tDe)).toEqual({ ok: true, value: 600_000 });
    expect(parseInput(field("snapshot.intervalMs"), "0", tDe)).toEqual({ ok: true, value: 0 });
    expect(parseInput(field("board.maxCards"), "4", tDe)).toEqual({ ok: true, value: 4 });
  });

  it("leer heißt: nicht setzen (null)", () => {
    expect(parseInput(field("agent.timeoutMs"), "  ", tDe)).toEqual({ ok: true, value: null });
  });

  it.each([
    ["board.maxCards", "0", "mindestens 1"],
    ["board.maxCards", "9", "höchstens 8"],
    ["board.maxCards", "1,5", "ganze Zahl"],
    ["agent.timeoutMs", "0,5", "mindestens 1 Minuten"],
    ["agent.timeoutMs", "-3", "Bitte eine Zahl"],
    ["agent.timeoutMs", "abc", "Bitte eine Zahl"],
    ["snapshot.intervalMs", "1e3", "Bitte eine Zahl"],
  ])("lehnt %s=%s ab", (key, input, text) => {
    const r = parseInput(field(key), input, tDe);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toContain(text);
  });
});

describe("Anzeige", () => {
  it("toDisplay/formatValue", () => {
    expect(toDisplay(field("agent.timeoutMs"), 7_200_000, ctxDe.format)).toBe("120");
    expect(toDisplay(field("agent.timeoutMs"), 90_000, ctxDe.format)).toBe("1,5");
    expect(formatValue(field("agent.timeoutMs"), 7_200_000, ctxDe)).toBe("120 Minuten");
    expect(formatValue(field("snapshot.intervalMs"), 0, ctxDe)).toBe("aus");
    expect(formatValue(field("snapshot.intervalMs"), 600_000, ctxDe)).toBe("600 Sekunden");
    expect(formatValue(field("board.maxCards"), 3, ctxDe)).toBe("3");
  });
});

describe("patchFromForm", () => {
  it("globale Werte und Zurücksetzen durch leere Felder", () => {
    const { patch, errors } = patchFromForm(form({ "board.maxCards": "2", "agent.timeoutMs": "", "snapshot.intervalMs": "300" }), REGISTRY, tDe);
    expect(errors).toEqual({});
    expect(patch).toEqual({ "board.maxCards": 2, "agent.timeoutMs": null, "snapshot.intervalMs": 300_000 });
  });

  it("Projektbereich: nur Einstellungen mit Bereich project; Projektfelder und Unbekanntes bleiben weg", () => {
    const { patch, errors } = patchFromForm(form({ "snapshot.intervalMs": "0", "board.maxCards": "2", name: "x", gibtsnicht: "1" }), REGISTRY, tDe, "project");
    expect(errors).toEqual({});
    expect(patch).toEqual({ "snapshot.intervalMs": 0 });
  });

  it("meldet Fehler je Feld und lässt unbekannte Felder weg", () => {
    const { patch, errors } = patchFromForm(form({ "board.maxCards": "x", "agent.timeoutMs": "30", gibtsnicht: "1" }), REGISTRY, tDe);
    expect(Object.keys(errors)).toEqual(["board.maxCards"]);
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
    expect(workerRows(view(), ctxDe)).toEqual([]);
  });
  it("sortiert jüngste zuerst, bei Gleichstand nach Kennung", () => {
    const rows = workerRows(view({ workers: [report({ workerId: "b" }), report({ workerId: "a" }), report({ workerId: "neu", reportedAt: "2026-12-07T11:00:00Z" })] }), ctxDe);
    expect(rows.map((r) => r.workerId)).toEqual(["neu", "a", "b"]);
  });
  it("Status als Text und Quelle je Wert", () => {
    const [ok, tot] = workerRows(view({ workers: [report({ workerId: "ok" }), report({ workerId: "tot", reachable: false })] }), ctxDe);
    expect(ok?.status).toBe("reachable");
    expect(tot?.status).toBe("unreachable");
    expect(ok?.values.map((v) => v.text)).toEqual(["90 Minuten (worker-plugins.json)"]); // die Kapazität steht in `concurrency`, nicht in den Werten
    expect(ok?.reportedAt).toBe(ctxDe.format.dateTime("2026-12-07T10:00:00Z"));
  });
  it("laufende Jobs verlinken auf die Aufgabe", () => {
    const job = { jobId: "j1", runId: "r1", taskId: "t1", kind: "build", startedAt: "2026-12-07T10:00:00Z" };
    const [row] = workerRows(view({ workers: [report({ jobs: [job] })] }), ctxDe);
    expect(row?.jobs).toEqual([{ jobId: "j1", taskId: "t1", kind: "build", href: "/tasks/t1", startedAt: ctxDe.format.dateTime(job.startedAt) }]);
  });
});

describe("describeOrigin", () => {
  it("UI-Wert zuerst", () => {
    const v = view({ global: { ...view().global, "agent.timeoutMs": { ui: 3_600_000, default: 7_200_000 } }, workers: [report()] });
    expect(describeOrigin(field("agent.timeoutMs"), v, ctxDe)).toEqual({ kind: "ui", text: "in der UI gesetzt: 60 Minuten" });
  });
  it("sonst der wirksame Wert des Workers mit Quelle", () => {
    const v = view({ workers: [report()] });
    expect(describeOrigin(field("agent.timeoutMs"), v, ctxDe).text).toBe("wirksam beim Worker: 90 Minuten (worker-plugins.json)");
  });
  it("sonst: kein Worker gemeldet", () => {
    expect(describeOrigin(field("agent.timeoutMs"), view(), ctxDe)).toMatchObject({ kind: "no-worker" });
    expect(describeOrigin(field("agent.timeoutMs"), view(), ctxDe).text).toContain("kein Worker gemeldet");
  });
  it("Sicherung ohne UI-Wert: Standard", () => {
    expect(describeOrigin(field("snapshot.intervalMs"), view(), ctxDe)).toEqual({ kind: "default", text: "Standard: 600 Sekunden" });
  });
  it("ein nicht erreichbarer Worker gibt keine Werte vor", () => {
    const v = view({ workers: [report({ reachable: false })] });
    expect(describeOrigin(field("agent.timeoutMs"), v, ctxDe)).toMatchObject({ kind: "no-worker" });
    expect(timeoutWarning(v, ctxDe)).toBeUndefined();
  });
  it("nimmt die jüngste erreichbare Meldung", () => {
    const v = view({ workers: [report({ workerId: "tot", reachable: false, reportedAt: "2026-12-07T11:00:00Z", effective: { ...report().effective, "agent.timeoutMs": { value: 480_000, source: "env" } } }), report({ workerId: "ok" })] });
    expect(describeOrigin(field("agent.timeoutMs"), v, ctxDe).text).toContain("90 Minuten (worker-plugins.json)");
  });
  it("nimmt die jüngste Meldung", () => {
    const v = view({ workers: [report({ reportedAt: "2026-12-07T09:00:00Z" }), report({ workerId: "neu", effective: { ...report().effective, "agent.timeoutMs": { value: 360_000, source: "default" } } })] });
    expect(describeOrigin(field("agent.timeoutMs"), v, ctxDe).text).toContain("6 Minuten (Standard)");
  });
});

const entry = (over: Partial<ProjectSettingEntry>): ProjectSettingEntry => ({ ...REGISTRY[2]!, value: 600_000, source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Quelle je Projekt (Projekt > global > Worker > Standard)", () => {
  const f = field("snapshot.intervalMs");
  it("beschreibt jede Stufe", () => {
    expect(describeProjectOrigin(f, entry({ source: "project", value: 0, own: 0 }), ctxDe)).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: aus" });
    expect(describeProjectOrigin(f, entry({ source: "global", value: 300_000 }), ctxDe)).toEqual({ kind: "global", text: "wie global (in der UI gesetzt): 300 Sekunden" });
    expect(describeProjectOrigin(f, entry({ source: "worker", value: 60_000, workerSource: "env" }), ctxDe)).toEqual({ kind: "worker", text: "wirksam beim Worker: 60 Sekunden (Umgebung des Workers)" });
    expect(describeProjectOrigin(f, entry({}), ctxDe)).toEqual({ kind: "default", text: "Standard: 600 Sekunden" });
  });
});

describe("Zeilen der Seiten", () => {
  it("globale Seite: UI-Wert in der Einheit der Eingabe, Warnung nur am Zeitlimit", () => {
    const v = view({ global: { ...view().global, "agent.timeoutMs": { ui: 18_000_000, default: 7_200_000 } }, workers: [report()] });
    const rows = globalRows(v, "worker", ctxDe);
    expect(rows.map((r) => r.key)).not.toContain("worker.concurrency"); // Kapazität je Worker auf /workers
    const [, timeout] = rows;
    expect(timeout).toMatchObject({ key: "agent.timeoutMs", value: "300", isSet: true, originKind: "ui" });
    expect(timeout?.warning).toContain("Obergrenze");
  });

  it("globale Seite zeigt keine Werte je Projekt: keine Zeile hat einen Projektbezug", () => {
    const rows = globalRows(view({ projects: { p1: { "snapshot.intervalMs": 0 } } }), "snapshot", ctxDe);
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("p1");
  });

  it("Projektseite: Projektwert, sonst leer mit Quelle", () => {
    expect(projectRows([entry({ source: "project", value: 0, own: 0 })], "snapshot", ctxDe)[0]).toMatchObject({ value: "0", isSet: true, originKind: "project" });
    expect(projectRows([entry({ source: "global", value: 300_000 })], "snapshot", ctxDe)[0]).toMatchObject({ value: "", isSet: false, originKind: "global" });
    expect(projectRows([entry({})], "worker", ctxDe)).toEqual([]);
  });
});

describe("timeoutWarning", () => {
  const withMax = (ui: number | null) => view({ global: { ...view().global, "agent.timeoutMs": { ui, default: 7_200_000 } }, workers: [report()] });
  it("warnt, wenn das Zeitlimit über der Obergrenze des Plugins liegt", () => {
    expect(timeoutWarning(withMax(18_000_000), ctxDe)).toMatch(/Obergrenze des Agent-Plugins \(240 Minuten/);
  });
  it("keine Warnung darunter, ohne Worker oder ohne Obergrenze", () => {
    expect(timeoutWarning(withMax(3_600_000), ctxDe)).toBeUndefined();
    expect(timeoutWarning(view(), ctxDe)).toBeUndefined();
    expect(timeoutWarning(view({ workers: [report({ effective: { ...report().effective, "agent.maxTimeoutMs": null } })] }), ctxDe)).toBeUndefined();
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
const boolField = fieldOf(WITH_BOOL, "deps.planEarly", tDe)!;
const planEntry = (over: Partial<ProjectSettingEntry> = {}): ProjectSettingEntry => ({ ...PLAN_EARLY, value: false, source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Typ bool", () => {
  it("fieldFromDef: Feld ohne Einheit und Grenzen", () => {
    const f = fieldFromDef(PLAN_EARLY, tDe);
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
    expect(Object.values(BOOL_STATE_KEYS).map((k) => tDe(k))).toEqual(["Standard", "an", "aus"]);
    expect(Object.values(BOOL_STATE_KEYS).map((k) => tEn(k))).toEqual(["Default", "on", "off"]);
  });

  it("toBoolState: Unbekanntes = nicht gesetzt; Hidden-Wert wird von parseInput gelesen", () => {
    expect(toBoolState("true")).toBe("true");
    expect(toBoolState("false")).toBe("false");
    expect(toBoolState("")).toBe("");
    expect(toBoolState("x")).toBe("");
    for (const state of ["", "true", "false"] as const) {
      const expected = state === "" ? null : state === "true";
      expect(parseInput(boolField, hiddenBoolValue(state), tDe)).toEqual({ ok: true, value: expected });
    }
  });

  it("parseInput: leer = null, an/true = true, aus/false = false, alles andere ein Fehler", () => {
    expect(parseInput(boolField, "", tDe)).toEqual({ ok: true, value: null });
    for (const on of ["true", "an", "on", "AN"]) expect(parseInput(boolField, on, tDe)).toEqual({ ok: true, value: true });
    for (const off of ["false", "aus", "off", "0"]) expect(parseInput(boolField, off, tDe)).toEqual({ ok: true, value: false });
    const bad = parseInput(boolField, "vielleicht", tDe);
    expect(bad.ok).toBe(false);
    expect(bad.ok ? "" : bad.error).toContain("an");
  });

  it("patchFromForm: im Projektbereich; im globalen Bereich nicht (nur je Projekt)", () => {
    const f = form({ "deps.planEarly": "true", "snapshot.intervalMs": "0" });
    expect(patchFromForm(f, WITH_BOOL, tDe, "project")).toEqual({ patch: { "deps.planEarly": true, "snapshot.intervalMs": 0 }, errors: {} });
    expect(patchFromForm(form({ "deps.planEarly": "false" }), WITH_BOOL, tDe, "project").patch).toEqual({ "deps.planEarly": false });
    expect(patchFromForm(form({ "deps.planEarly": "" }), WITH_BOOL, tDe, "project").patch).toEqual({ "deps.planEarly": null });
    expect(patchFromForm(f, WITH_BOOL, tDe, "global").patch).toEqual({ "snapshot.intervalMs": 0 }); // deps.planEarly fehlt: nur je Projekt
    expect(Object.keys(patchFromForm(form({ "deps.planEarly": "x" }), WITH_BOOL, tDe, "project").errors)).toEqual(["deps.planEarly"]);
  });

  it("resetPatch setzt auf null", () => {
    expect(resetPatch(WITH_BOOL, "deps.planEarly", "project")).toEqual({ "deps.planEarly": null });
    expect(resetPatch(WITH_BOOL, "deps.planEarly", "global")).toBeUndefined();
  });

  it("formatValue: an/aus; Herkunftstext je Projekt", () => {
    expect(formatValue(boolField, true, ctxDe)).toBe("an");
    expect(formatValue(boolField, false, ctxDe)).toBe("aus");
    expect(describeProjectOrigin(boolField, planEntry({ source: "project", value: true, own: true }), ctxDe)).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: an" });
    expect(describeProjectOrigin(boolField, planEntry(), ctxDe)).toEqual({ kind: "default", text: "Standard: aus" });
  });

  it("projectRows: Wert der Auswahl (true/false), leer = nicht gesetzt; Abschnitt „Abhängigkeiten“ nur auf der Projektseite", () => {
    expect(projectRows([planEntry({ source: "project", value: true, own: true })], "deps", ctxDe)[0]).toMatchObject({ type: "bool", value: "true", isSet: true, originKind: "project" });
    expect(projectRows([planEntry({ source: "project", value: false, own: false })], "deps", ctxDe)[0]).toMatchObject({ value: "false", isSet: true });
    expect(projectRows([planEntry()], "deps", ctxDe)[0]).toMatchObject({ value: "", isSet: false, originKind: "default", origin: "Standard: aus" });
    const v = view({ registry: WITH_BOOL, sections: [...SECTIONS, { id: "deps", title: "Abhängigkeiten", description: "Wann geplant wird." }] });
    expect(sectionsFor(v, "project", tDe).map((s) => s.id)).toContain("deps");
    expect(sectionsFor(v, "global", tDe).map((s) => s.id)).not.toContain("deps");
    expect(globalRows(v, "deps", ctxDe)).toEqual([]);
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
const textField = fieldOf(WITH_TEXT, "decisions.path", tDe)!;
const pathEntry = (over: Partial<ProjectSettingEntry> = {}): ProjectSettingEntry => ({ ...DECISIONS_PATH, value: "docs/decisions", source: "default", own: null, global: null, ...over }) as ProjectSettingEntry;

describe("Typ string", () => {
  it("fieldFromDef: Textfeld mit Grenze und Format", () => {
    expect(textField).toMatchObject({ type: "string", maxLength: 200, format: "repo-path", perProject: true, global: false });
  });

  it("Abschnitt „Entscheidungen“ nur für den Bereich project", () => {
    const v = view({ registry: WITH_TEXT, sections: [...SECTIONS, { id: "decisions", title: "Entscheidungen", description: "Festhalten." }] });
    expect(sectionsFor(v, "project", tDe).find((s) => s.id === "decisions")?.fields.map((f) => f.key)).toEqual(["decisions.record", "decisions.path"]);
    expect(sectionsFor(v, "global", tDe).map((s) => s.id)).not.toContain("decisions");
  });

  it("parseInput: leer = null, gültig, ungültig mit Grund", () => {
    expect(parseInput(textField, "", tDe)).toEqual({ ok: true, value: null });
    expect(parseInput(textField, "   ", tDe)).toEqual({ ok: true, value: null });
    expect(parseInput(textField, "doc/entscheidungen-2", tDe)).toEqual({ ok: true, value: "doc/entscheidungen-2" });
    expect(parseInput(textField, "a,b", tDe)).toMatchObject({ ok: false });
    for (const bad of ["/abs", "../x", "a/../b", "a//b", "a\\b", ".git/x", ".quine", "a/", "a\u0000b", " a", "a b", "ä", "x".repeat(201)]) {
      const r = parseInput(textField, bad, tDe);
      expect(r.ok, JSON.stringify(bad)).toBe(false);
      expect(r.ok ? "" : r.error).toContain("Ordner der Entscheidungen");
    }
    expect(validateRepoPath("a/", tDe)).toContain("nicht mit /");
    expect(validateRepoPath("docs/decisions", tDe)).toBeNull();
  });

  it("patchFromForm mit Text- und Schalterfeld; Fehler je Feld", () => {
    expect(patchFromForm(form({ "decisions.record": "true", "decisions.path": "doc/x" }), WITH_TEXT, tDe, "project")).toEqual({ patch: { "decisions.record": true, "decisions.path": "doc/x" }, errors: {} });
    expect(patchFromForm(form({ "decisions.path": "" }), WITH_TEXT, tDe, "project").patch).toEqual({ "decisions.path": null });
    expect(Object.keys(patchFromForm(form({ "decisions.path": "../x" }), WITH_TEXT, tDe, "project").errors)).toEqual(["decisions.path"]);
    expect(patchFromForm(form({ "decisions.path": "doc/x" }), WITH_TEXT, tDe, "global").patch).toEqual({}); // nur je Projekt
    expect(resetPatch(WITH_TEXT, "decisions.path", "project")).toEqual({ "decisions.path": null });
  });

  it("formatValue/inputValue/describeProjectOrigin/projectRows", () => {
    expect(formatValue(textField, "docs/decisions", ctxDe)).toBe("docs/decisions");
    expect(inputValue(textField, "docs/decisions", ctxDe.format)).toBe("docs/decisions");
    expect(describeProjectOrigin(textField, { source: "project", value: "doc/x" }, ctxDe)).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: doc/x" });
    expect(describeProjectOrigin(textField, { source: "default", value: "docs/decisions" }, ctxDe).text).toBe("Standard: docs/decisions");
    expect(projectRows([pathEntry()], "decisions", ctxDe)[0]).toMatchObject({ type: "string", value: "", isSet: false, originKind: "default" });
    expect(projectRows([pathEntry({ source: "project", value: "doc/x", own: "doc/x" })], "decisions", ctxDe)[0]).toMatchObject({ value: "doc/x", isSet: true, originKind: "project" });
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
const choiceField = fieldOf(WITH_CHOICE, "secrets.patterns", tDe)!;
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
    expect(parseInput(choiceField, "", tDe)).toEqual({ ok: true, value: null });
    for (const option of ["off", "warn", "block"]) expect(parseInput(choiceField, option, tDe)).toEqual({ ok: true, value: option });
    for (const bad of ["an", "WARNX", "1"]) expect(parseInput(choiceField, bad, tDe).ok).toBe(false);
  });

  it("patchFromForm: nur im Projektbereich; resetPatch setzt auf null", () => {
    expect(patchFromForm(form({ "secrets.patterns": "warn" }), WITH_CHOICE, tDe, "project")).toEqual({ patch: { "secrets.patterns": "warn" }, errors: {} });
    expect(patchFromForm(form({ "secrets.patterns": "warn" }), WITH_CHOICE, tDe, "global").patch).toEqual({});
    expect(Object.keys(patchFromForm(form({ "secrets.patterns": "x" }), WITH_CHOICE, tDe, "project").errors)).toEqual(["secrets.patterns"]);
    expect(resetPatch(WITH_CHOICE, "secrets.patterns", "project")).toEqual({ "secrets.patterns": null });
  });

  it("formatValue und Herkunft: Beschriftung der Option", () => {
    expect(formatValue(choiceField, "warn", ctxDe)).toBe("Warnen");
    expect(describeProjectOrigin(choiceField, patternEntry(), ctxDe)).toEqual({ kind: "default", text: "Standard: Blockieren" });
    expect(describeProjectOrigin(choiceField, patternEntry({ source: "project", value: "off", own: "off" }), ctxDe)).toEqual({ kind: "project", text: "für dieses Projekt gesetzt: Aus" });
  });

  it("projectRows: Wert der Auswahl, Abschnitt „Sicherheit“ nur auf der Projektseite", () => {
    expect(projectRows([patternEntry({ source: "project", value: "warn", own: "warn" })], "security", ctxDe)[0]).toMatchObject({ type: "choice", value: "warn", isSet: true, originKind: "project" });
    expect(projectRows([patternEntry()], "security", ctxDe)[0]).toMatchObject({ value: "", isSet: false, origin: "Standard: Blockieren" });
    const v = view({ registry: WITH_CHOICE, sections: [...SECTIONS, { id: "security", title: "Sicherheit", description: "" }] });
    expect(sectionsFor(v, "project", tDe).map((s) => s.id)).toContain("security");
    expect(sectionsFor(v, "global", tDe).map((s) => s.id)).not.toContain("security");
  });
});

describe("Quelle → Chip", () => {
  it("Label und Farbgruppe", () => {
    expect(sourceChip("project", tDe)).toEqual({ label: "Projekt", tone: "blue" });
    expect(sourceChip("global", tDe)).toEqual({ label: "Global", tone: "gray" });
    expect(sourceChip("ui", tDe)).toEqual({ label: "Global", tone: "gray" });
    expect(sourceChip("worker", tDe)).toEqual({ label: "Worker", tone: "gray" });
    expect(sourceChip("default", tDe)).toEqual({ label: "Standard", tone: "gray" });
    expect(sourceChip("no-worker", tDe)).toEqual({ label: "unbekannt", tone: "gray" });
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
    expect(ticketSource({ trackerPlugin: "tracker-github", intakeLabel: "quine" }, plugins, tDe)).toBe("GitHub Issues · Label quine");
    expect(ticketSource({ trackerPlugin: "x", intakeLabel: "q" }, [], tDe)).toBe("x · Label q");
    expect(ticketSource({ trackerPlugin: null, intakeLabel: "q" }, plugins, tDe)).toBe("keine Ticketquelle");
  });
});

describe("Englisch", () => {
  const f = fieldOf(REGISTRY, "agent.timeoutMs", tEn)!;
  it("Beschriftung aus dem Katalog, Zahl und Einheit in der Sprache", () => {
    expect(f.label).toBe("Time limit of an agent run");
    expect(formatValue(f, 5_400_000, ctxEn)).toBe("90 minutes");
    expect(toDisplay(f, 90_000, ctxEn.format)).toBe("1.5");
    expect(toDisplay(f, 90_000, ctxDe.format)).toBe("1,5");
    expect(toDisplay(f, 7_200_000_000, ctxEn.format)).toBe("120000");
  });
  it("Herkunft, Quelle und Fehler englisch", () => {
    expect(describeOrigin(f, view({ workers: [report()] }), ctxEn).text).toBe("effective on the worker: 90 minutes (worker-plugins.json)");
    expect(sourceChip("project", tEn).label).toBe("Project");
    expect(parseInput(f, "abc", tEn)).toEqual({ ok: false, error: "Time limit of an agent run: Please enter a number." });
    expect(validateRepoPath("/x", tEn)).toBe("The path must be relative to the repo");
  });
  it("Zeilen des Workers: Status als Schlüssel, Zeit in der Sprache", () => {
    const rows = workerRows(view({ workers: [report()] }), ctxEn);
    expect(rows[0]?.status).toBe("reachable");
    expect(rows[0]?.reportedAt).toBe(ctxEn.format.dateTime("2026-12-07T10:00:00Z"));
    expect(ticketSource({ trackerPlugin: null, intakeLabel: "q" }, [], tEn)).toBe("no ticket source");
  });
});

describe("Messaging-Endpunkt von Teams", () => {
  const urlDef: SettingDef = { key: "chat.teams.publicUrl", scope: "global", type: "string", default: "", maxLength: 300, label: "Öffentliche Adresse", description: "Adresse.", section: "worker" };
  it("Hinweiszeile nur an chat.teams.publicUrl und nur mit Endpunkt, de/en", () => {
    const endpoint = "https://q.example.org/api/chat/teams/messages";
    const v = view({ registry: [...REGISTRY, urlDef], teamsMessagingEndpoint: endpoint });
    const rows = globalRows(v, "worker", ctxDe);
    expect(rows.find((r) => r.key === "chat.teams.publicUrl")?.note).toBe(`Messaging-Endpunkt für die Bot-Registrierung: ${endpoint}`);
    expect(rows.filter((r) => r.key !== "chat.teams.publicUrl").every((r) => r.note === undefined)).toBe(true);
    expect(globalRows(v, "worker", ctxEn).find((r) => r.key === "chat.teams.publicUrl")?.note).toBe(`Messaging endpoint for the bot registration: ${endpoint}`);
    const none = globalRows(view({ registry: [...REGISTRY, urlDef] }), "worker", ctxDe);
    expect(none.find((r) => r.key === "chat.teams.publicUrl")?.note).toBeUndefined();
  });
});
