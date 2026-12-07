import { describe, expect, it } from "vitest";
import { SECTIONS, describeOrigin, fieldOf, formatValue, parseInput, patchFromForm, projectFieldName, resetPatch, timeoutWarning, toDisplay } from "@/lib/settings-form";
import type { SettingsView } from "@/lib/types";

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const field = (key: string) => fieldOf(key)!;

const view = (over: Partial<SettingsView> = {}): SettingsView => ({
  global: {
    "worker.concurrency": { ui: null, default: 1 },
    "agent.timeoutMs": { ui: null, default: 7_200_000 },
    "snapshot.intervalMs": { ui: null, default: 600_000 },
  },
  projects: {},
  workers: [],
  ...over,
});
const report = (over: Record<string, unknown> = {}) => ({
  workerId: "w",
  reportedAt: "2026-12-07T10:00:00Z",
  effective: { "worker.concurrency": { value: 3, source: "env" as const }, "agent.timeoutMs": { value: 5_400_000, source: "file" as const }, "agent.maxTimeoutMs": 14_400_000 },
  ...over,
});

describe("Aufbau der Seite", () => {
  it("hat die Abschnitte „Worker und Agent“ und „Sicherung“", () => {
    expect(SECTIONS.map((s) => s.title)).toEqual(["Worker und Agent", "Sicherung"]);
    expect(SECTIONS.flatMap((s) => s.fields.map((f) => f.key))).toEqual(["worker.concurrency", "agent.timeoutMs", "snapshot.intervalMs"]);
    expect(field("snapshot.intervalMs").perProject).toBe(true);
    expect(field("snapshot.intervalMs").notYetEffective).toBeUndefined();
    expect(field("snapshot.intervalMs").description).not.toMatch(/Baustein C|wirkt aber erst/);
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

  it("leer heißt: in der UI nicht setzen (null)", () => {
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
  it("globale Werte, Werte je Projekt und Zurücksetzen durch leere Felder", () => {
    const { patch, errors } = patchFromForm(
      form({ "worker.concurrency": "2", "agent.timeoutMs": "", "snapshot.intervalMs": "300", [projectFieldName("p1", "snapshot.intervalMs")]: "0", [projectFieldName("p2", "snapshot.intervalMs")]: "" }),
    );
    expect(errors).toEqual({});
    expect(patch).toEqual({
      "worker.concurrency": 2,
      "agent.timeoutMs": null,
      "snapshot.intervalMs": 300_000,
      projects: { p1: { "snapshot.intervalMs": 0 }, p2: { "snapshot.intervalMs": null } },
    });
  });

  it("meldet Fehler je Feld und lässt unbekannte Felder weg", () => {
    const { patch, errors } = patchFromForm(form({ "worker.concurrency": "x", "agent.timeoutMs": "30", gibtsnicht: "1", "project:p1:worker.concurrency": "2" }));
    expect(Object.keys(errors)).toEqual(["worker.concurrency"]);
    expect(patch).toEqual({ "agent.timeoutMs": 1_800_000 });
  });
});

describe("resetPatch", () => {
  it("setzt einen globalen Wert oder einen Projektwert auf null", () => {
    expect(resetPatch("agent.timeoutMs")).toEqual({ "agent.timeoutMs": null });
    expect(resetPatch("snapshot.intervalMs", "p1")).toEqual({ projects: { p1: { "snapshot.intervalMs": null } } });
  });
  it("unbekannter Schlüssel oder Projektwert ohne Projektbezug: undefined", () => {
    expect(resetPatch("gibtsnicht")).toBeUndefined();
    expect(resetPatch("agent.timeoutMs", "p1")).toBeUndefined();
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
  it("nimmt die jüngste Meldung", () => {
    const v = view({ workers: [report({ reportedAt: "2026-12-07T09:00:00Z" }), report({ workerId: "neu", effective: { ...report().effective, "worker.concurrency": { value: 6, source: "default" } } })] });
    expect(describeOrigin(field("worker.concurrency"), v).text).toContain("6 (Standard)");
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
