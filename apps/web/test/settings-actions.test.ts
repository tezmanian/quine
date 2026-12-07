import { beforeEach, describe, expect, it, vi } from "vitest";

const patchSettings = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ patchSettings: (...args: unknown[]) => patchSettings(...args) }));

const { saveSettingsAction, resetSettingAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

beforeEach(() => {
  patchSettings.mockReset();
});

describe("saveSettingsAction", () => {
  it("prüft die Eingabe vor dem Aufruf des Servers", async () => {
    const r = await saveSettingsAction(undefined, form({ "worker.concurrency": "99" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("höchstens 8");
    expect(r.fieldErrors).toHaveProperty(["worker.concurrency"]);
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

  it("Knopf „Zurücksetzen“ setzt nur das genannte Feld zurück (global und je Projekt)", async () => {
    patchSettings.mockResolvedValue({});
    await saveSettingsAction(undefined, form({ reset: "agent.timeoutMs", "agent.timeoutMs": "999" }));
    expect(patchSettings).toHaveBeenLastCalledWith({ "agent.timeoutMs": null });
    await saveSettingsAction(undefined, form({ reset: "project:p1:snapshot.intervalMs" }));
    expect(patchSettings).toHaveBeenLastCalledWith({ projects: { p1: { "snapshot.intervalMs": null } } });
  });
});

describe("resetSettingAction", () => {
  it("unbekannter Schlüssel: Fehler, kein Aufruf", async () => {
    const r = await resetSettingAction(undefined, form({ key: "gibtsnicht" }));
    expect(r).toEqual({ ok: false, error: "Unbekannte Einstellung" });
    expect(patchSettings).not.toHaveBeenCalled();
  });

  it("Fehler des Servers (z. B. unbekanntes Projekt) kommen im Klartext an", async () => {
    patchSettings.mockImplementation(async () => {
      throw new ServerError(404, "not_found", "Projekt x nicht gefunden");
    });
    const r = await resetSettingAction(undefined, form({ key: "snapshot.intervalMs", projectId: "x" }));
    expect(r).toEqual({ ok: false, error: "Projekt x nicht gefunden" });
  });
});
