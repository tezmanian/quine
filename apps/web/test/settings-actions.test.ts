import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SettingDef } from "@/lib/types";

const patchSettings = vi.fn();
const patchProjectSettings = vi.fn();
const getSettings = vi.fn();
const patchWorkerSettings = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  patchSettings: (...args: unknown[]) => patchSettings(...args),
  patchProjectSettings: (...args: unknown[]) => patchProjectSettings(...args),
  getSettings: () => getSettings(),
  patchWorkerSettings: (...args: unknown[]) => patchWorkerSettings(...args),
}));

const { saveSettingsAction, resetSettingAction, saveProjectSettingsAction, saveWorkerConcurrencyAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const registry: SettingDef[] = [
  { key: "board.maxCards", scope: "global", type: "int", min: 1, max: 8, default: 1, label: "Höchstzahl Karten", description: "", unit: "count", section: "worker" },
  { key: "agent.timeoutMs", scope: "global", type: "int", min: 60_000, default: 7_200_000, label: "Zeitlimit eines Agent-Laufs", description: "", unit: "minutes", section: "worker" },
  { key: "snapshot.intervalMs", scope: "both", type: "int", min: 0, default: 600_000, label: "Abstand der Zwischensicherung", description: "", unit: "seconds", section: "snapshot", zeroMeansOff: true },
];

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => {
  patchSettings.mockReset();
  patchProjectSettings.mockReset();
  getSettings.mockReset();
  patchWorkerSettings.mockReset();
  getSettings.mockResolvedValue({ registry });
});

describe("saveSettingsAction", () => {
  it("prüft die Eingabe vor dem Aufruf des Servers", async () => {
    const r = await saveSettingsAction(undefined, form({ "board.maxCards": "99" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("höchstens 8");
    expect(r.fieldErrors).toHaveProperty(["board.maxCards"]);
    expect(patchSettings).not.toHaveBeenCalled();
  });

  it("schickt die umgerechneten Werte und meldet Erfolg", async () => {
    patchSettings.mockResolvedValue({});
    const r = await saveSettingsAction(undefined, form({ "agent.timeoutMs": "90" }));
    expect(r).toMatchObject({ ok: true });
    expect(patchSettings).toHaveBeenCalledWith({ "agent.timeoutMs": 5_400_000 });
  });

  it("zeigt die Meldung des Servers im Klartext", async () => {
    patchSettings.mockImplementation(async () => {
      throw new ServerError(400, "invalid_settings", "agent.timeoutMs muss mindestens 1 Minute (60000 ms) sein", ["agent.timeoutMs: zu klein"]);
    });
    const r = await saveSettingsAction(undefined, form({ "agent.timeoutMs": "5" }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("agent.timeoutMs muss mindestens 1 Minute (60000 ms) sein (agent.timeoutMs: zu klein)");
  });

  it("unerwartete Fehler: allgemeine Meldung ohne Einzelheiten", async () => {
    patchSettings.mockImplementation(async () => {
      throw new Error("geheim: token=abc");
    });
    const r = await saveSettingsAction(undefined, form({ "agent.timeoutMs": "90" }));
    expect(r).toEqual({ ok: false, error: "Unerwarteter Fehler in der Web-Oberfläche" });
  });

  it("leeres Formular: nichts zu speichern", async () => {
    const r = await saveSettingsAction(undefined, form({}));
    expect(r.ok).toBe(false);
    expect(patchSettings).not.toHaveBeenCalled();
  });

  it("Knopf „Zurücksetzen“ setzt nur das genannte Feld zurück", async () => {
    patchSettings.mockResolvedValue({});
    await saveSettingsAction(undefined, form({ reset: "agent.timeoutMs", "agent.timeoutMs": "999" }));
    expect(patchSettings).toHaveBeenLastCalledWith({ "agent.timeoutMs": null });
  });
});

describe("resetSettingAction", () => {
  it("unbekannter Schlüssel: Fehler, kein Aufruf", async () => {
    const r = await resetSettingAction(undefined, form({ key: "gibtsnicht" }));
    expect(r).toEqual({ ok: false, error: "Unbekannte Einstellung" });
    expect(patchSettings).not.toHaveBeenCalled();
  });
});

describe("saveProjectSettingsAction", () => {
  const general = { name: "Alpha", automation: "autopilot", maxParallelRuns: "3", intakeLabel: "quine", trackerPlugin: "" };

  it("schickt Registerwerte und Projektfelder in einem Aufruf an das Projekt", async () => {
    patchProjectSettings.mockResolvedValue({});
    const r = await saveProjectSettingsAction(undefined, form({ projectId: "p1", ...general, "snapshot.intervalMs": "30" }));
    expect(r).toMatchObject({ ok: true });
    expect(patchProjectSettings).toHaveBeenCalledWith("p1", { "snapshot.intervalMs": 30_000, name: "Alpha", automation: "autopilot", maxParallelRuns: 3, intakeLabel: "quine", trackerPlugin: null });
  });

  it("Abschnitt „Allgemein“ allein: nur Projektfelder; Abschnitt ohne Projektfelder: nur Registerwerte", async () => {
    patchProjectSettings.mockResolvedValue({});
    await saveProjectSettingsAction(undefined, form({ projectId: "p1", ...general }));
    expect(patchProjectSettings).toHaveBeenLastCalledWith("p1", { name: "Alpha", automation: "autopilot", maxParallelRuns: 3, intakeLabel: "quine", trackerPlugin: null });
    await saveProjectSettingsAction(undefined, form({ projectId: "p1", "snapshot.intervalMs": "" }));
    expect(patchProjectSettings).toHaveBeenLastCalledWith("p1", { "snapshot.intervalMs": null });
  });

  it("globale Einstellungen werden im Projekt nicht geschickt", async () => {
    patchProjectSettings.mockResolvedValue({});
    const r = await saveProjectSettingsAction(undefined, form({ projectId: "p1", "board.maxCards": "2" }));
    expect(r.ok).toBe(false);
    expect(patchProjectSettings).not.toHaveBeenCalled();
  });

  it("„Zurücksetzen“ je Wert; Fehler der Eingabe und des Servers", async () => {
    patchProjectSettings.mockResolvedValue({});
    await saveProjectSettingsAction(undefined, form({ projectId: "p1", reset: "snapshot.intervalMs", "snapshot.intervalMs": "5" }));
    expect(patchProjectSettings).toHaveBeenLastCalledWith("p1", { "snapshot.intervalMs": null });
    expect(await saveProjectSettingsAction(undefined, form({ projectId: "p1", reset: "board.maxCards" }))).toEqual({ ok: false, error: "Unbekannte Einstellung" });
    const bad = await saveProjectSettingsAction(undefined, form({ projectId: "p1", "snapshot.intervalMs": "x" }));
    expect(bad.ok).toBe(false);
    patchProjectSettings.mockImplementation(async () => {
      throw new ServerError(404, "not_found", "Projekt x nicht gefunden");
    });
    expect(await saveProjectSettingsAction(undefined, form({ projectId: "x", "snapshot.intervalMs": "5" }))).toEqual({ ok: false, error: "Projekt x nicht gefunden" });
    expect((await saveProjectSettingsAction(undefined, form({ "snapshot.intervalMs": "5" }))).ok).toBe(false);
  });
});

describe("saveWorkerConcurrencyAction", () => {
  it("speichert 1 bis 8 für die Kennung dieses Workers", async () => {
    patchWorkerSettings.mockResolvedValue({});
    expect(await saveWorkerConcurrencyAction(undefined, form({ workerId: "w1", value: "4" }))).toMatchObject({ ok: true });
    expect(patchWorkerSettings).toHaveBeenCalledWith("w1", { "worker.concurrency": 4 });
    await saveWorkerConcurrencyAction(undefined, form({ workerId: "w1", value: "8" }));
    expect(patchWorkerSettings).toHaveBeenLastCalledWith("w1", { "worker.concurrency": 8 });
  });

  it("leeres Feld und „Zurücksetzen“ setzen zurück (null)", async () => {
    patchWorkerSettings.mockResolvedValue({});
    expect(await saveWorkerConcurrencyAction(undefined, form({ workerId: "w1", value: "" }))).toMatchObject({ ok: true, message: "Zurückgesetzt" });
    expect(patchWorkerSettings).toHaveBeenLastCalledWith("w1", { "worker.concurrency": null });
    await saveWorkerConcurrencyAction(undefined, form({ workerId: "w2", value: "3", reset: "1" }));
    expect(patchWorkerSettings).toHaveBeenLastCalledWith("w2", { "worker.concurrency": null });
  });

  it.each([
    ["0", "mindestens 1"],
    ["9", "höchstens 8"],
    ["1,5", "Zahl"],
    ["1.5", "ganze Zahl"],
    ["abc", "Zahl"],
  ])("lehnt %s ab, ohne den Server aufzurufen", async (value, text) => {
    const r = await saveWorkerConcurrencyAction(undefined, form({ workerId: "w1", value }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Gleichzeitige Jobs");
    expect(r.error).toContain(text);
    expect(patchWorkerSettings).not.toHaveBeenCalled();
  });

  it("ohne Kennung kein Aufruf; Meldung des Servers im Klartext", async () => {
    expect((await saveWorkerConcurrencyAction(undefined, form({ value: "2" }))).ok).toBe(false);
    patchWorkerSettings.mockImplementation(async () => {
      throw new ServerError(403, "forbidden", "Keine Berechtigung");
    });
    const r = await saveWorkerConcurrencyAction(undefined, form({ workerId: "w1", value: "2" }));
    expect(r.ok).toBe(false);
  });
});
