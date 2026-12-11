import { beforeEach, describe, expect, it, vi } from "vitest";
import { fieldFromDef, parseInput, patchFromForm, resetPatch } from "@/lib/settings-form";
import { projectRows } from "@/lib/settings-page";
import type { ProjectSettingEntry, SettingDef } from "@/lib/types";
import { ctxDe, ctxEn, tDe } from "./helpers/i18n";

const patchProjectSettings = vi.fn();
const getSettings = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  patchProjectSettings: (...args: unknown[]) => patchProjectSettings(...args),
  getSettings: () => getSettings(),
}));
const { saveProjectSettingsAction } = await import("@/app/actions");

const PROMPT_ROLES = ["planner", "plan-critic", "implementer", "reviewer"] as const;
const DEFS: SettingDef[] = PROMPT_ROLES.map((role) => ({
  key: `prompts.${role}`,
  scope: "project",
  type: "string",
  default: "",
  maxLength: 8000,
  multiline: true,
  label: `Prompt ${role}`,
  description: "",
  section: "prompts",
}));
const entry = (def: SettingDef, own: string | null): ProjectSettingEntry =>
  ({ ...def, value: own ?? "", source: own === null ? "default" : "project", own, global: null }) as unknown as ProjectSettingEntry;

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

describe("Prompts: Anzeige", () => {
  it("Feld ist mehrzeilig, Grenze 8000; Zeile zeigt den Wert aus der Einstellung", () => {
    const f = fieldFromDef(DEFS[0]!, tDe);
    expect(f).toMatchObject({ type: "string", maxLength: 8000, multiline: true });
    const rows = projectRows([entry(DEFS[0]!, "Zeile 1\nZeile 2"), entry(DEFS[1]!, null), entry(DEFS[2]!, null), entry(DEFS[3]!, null)], "prompts", ctxDe);
    expect(rows.map((r) => r.key)).toEqual(["prompts.planner", "prompts.plan-critic", "prompts.implementer", "prompts.reviewer"]);
    expect(rows[0]).toMatchObject({ value: "Zeile 1\nZeile 2", isSet: true });
    expect(rows[1]).toMatchObject({ value: "", isSet: false });
    expect(rows.every((r) => r.type === "string" && r.multiline === true)).toBe(true);
  });

  it("Pfad-Felder bleiben einzeilig", () => {
    const path: SettingDef = { key: "decisions.path", scope: "project", type: "string", default: "docs/decisions", maxLength: 200, format: "repo-path", label: "Ordner", description: "", section: "decisions" };
    expect(fieldFromDef(path, tDe)).not.toHaveProperty("multiline");
  });
});

describe("Prompts: Speichern", () => {
  beforeEach(() => {
    patchProjectSettings.mockReset();
    patchProjectSettings.mockResolvedValue({});
    getSettings.mockReset();
    getSettings.mockResolvedValue({ registry: DEFS });
  });

  it("parseInput: Zeilenumbrüche und Leerraum bleiben, 8000 ok, 8001 Fehler, leer = zurücksetzen", () => {
    const f = fieldFromDef(DEFS[0]!, tDe);
    expect(parseInput(f, "  a\n\n b  ", tDe)).toEqual({ ok: true, value: "  a\n\n b  " });
    expect(parseInput(f, "a\r\nb\rc", tDe)).toEqual({ ok: true, value: "a\nb\nc" }); // Browser senden CRLF
    expect(parseInput(f, "x".repeat(8000), tDe)).toMatchObject({ ok: true });
    const long = parseInput(f, "x".repeat(8001), tDe);
    expect(long.ok).toBe(false);
    expect(parseInput(f, "  \n ", tDe)).toEqual({ ok: true, value: null });
    expect(parseInput(f, "", tDe)).toEqual({ ok: true, value: null });
  });

  it("Formular → Patch im Projektbereich; Aktion sendet PATCH an den Server", async () => {
    const { patch, errors } = patchFromForm(form({ "prompts.planner": "Plane klein.\nSchreibe Tests.", "prompts.reviewer": "" }), DEFS, tDe, "project");
    expect(errors).toEqual({});
    expect(patch).toEqual({ "prompts.planner": "Plane klein.\nSchreibe Tests.", "prompts.reviewer": null });
    const r = await saveProjectSettingsAction(undefined, form({ projectId: "p1", "prompts.implementer": "Nutze pnpm.\n" }));
    expect(r.ok).toBe(true);
    expect(patchProjectSettings).toHaveBeenCalledWith("p1", { "prompts.implementer": "Nutze pnpm.\n" });
  });

  it("zu lang: Fehler am Feld, kein Aufruf des Servers", async () => {
    const r = await saveProjectSettingsAction(undefined, form({ projectId: "p1", "prompts.planner": "x".repeat(8001) }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.fieldErrors?.["prompts.planner"]).toBeTruthy();
    expect(patchProjectSettings).not.toHaveBeenCalled();
  });

  it("Zurücksetzen: null für den Schlüssel", async () => {
    expect(resetPatch(DEFS, "prompts.planner", "project")).toEqual({ "prompts.planner": null });
    const r = await saveProjectSettingsAction(undefined, form({ projectId: "p1", reset: "prompts.planner" }));
    expect(r.ok).toBe(true);
    expect(patchProjectSettings).toHaveBeenCalledWith("p1", { "prompts.planner": null });
  });
});
