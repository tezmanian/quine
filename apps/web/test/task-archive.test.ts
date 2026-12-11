import { beforeEach, describe, expect, it, vi } from "vitest";
import { apiParams, bulkSummary, originText, parseArchiveParams, resultText, selectedIds } from "@/lib/archive";
import { ServerError } from "@/lib/server-client";
import { tDe, tEn } from "./helpers/i18n";

const taskAction = vi.fn();
const bulkArchive = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(async () => ({ get: () => undefined })), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ taskAction: (...a: unknown[]) => taskAction(...a), bulkArchive: (...a: unknown[]) => bulkArchive(...a) }));

const { setTaskArchivedAction, bulkArchiveAction } = await import("@/app/actions");

const form = (values: Record<string, string | string[]>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) for (const x of Array.isArray(v) ? v : [v]) f.append(k, x);
  return f;
};

beforeEach(() => {
  taskAction.mockReset();
  bulkArchive.mockReset();
});

describe("lib/archive: Auswahl und Herkunft", () => {
  it("selectedIds: ohne Leeres und Doppelte", () => {
    expect(selectedIds(form({ ids: ["a", "", "b", "a"] }))).toEqual(["a", "b"]);
    expect(selectedIds(form({}))).toEqual([]);
  });

  it("Herkunftstext von Hand und automatisch, de und en", () => {
    const manual = { archived: true, archive: { mode: "manual" as const, at: "2026-12-08T10:00:00.000Z", by: "Ada" } };
    expect(originText(manual, tDe, "de")).toBe("von Hand von Ada am 08.12.2026");
    expect(originText(manual, tEn, "en")).toBe("manually by Ada on 12/08/2026");
    expect(originText({ archived: true, archive: { mode: "auto", at: "2026-12-08T10:00:00.000Z" } }, tDe, "de")).toBe("automatisch am 08.12.2026");
    expect(originText({ archived: false }, tDe, "de")).toBe("");
  });

  it("Chip-Text für Zustände außerhalb der Endzustände; ohne Ergebnis-Filter zeigt „nur archivierte“ alle", () => {
    expect(resultText({ status: "planning" }, tDe)).not.toBe("planning");
    expect(apiParams(parseArchiveParams(new URLSearchParams("archived=true")))).not.toHaveProperty("status");
    expect(apiParams(parseArchiveParams(new URLSearchParams("")))).toHaveProperty("status");
  });

  it("Sammelergebnis: alles gut oder Teilerfolg mit Gründen", () => {
    expect(bulkSummary([{ ok: true }, { ok: true }], "archive", tDe)).toEqual({ ok: true, text: "2 Aufgaben archiviert." });
    const partial = bulkSummary([{ ok: true }, { ok: false, error: { code: "task_active", message: "x" } }], "archive", tDe);
    expect(partial.ok).toBe(false);
    expect(partial.text).toContain("1 von 2");
    expect(partial.text).toContain("erst abbrechen oder pausieren");
  });
});

describe("Aktionen", () => {
  it("Einzelaktion archiviert und holt zurück", async () => {
    taskAction.mockResolvedValue({});
    expect(await setTaskArchivedAction(undefined, form({ taskId: "t1", archived: "true" }))).toEqual({ ok: true, message: "Aufgabe archiviert" });
    expect(taskAction).toHaveBeenLastCalledWith("t1", "archive");
    expect(await setTaskArchivedAction(undefined, form({ taskId: "t1", archived: "false" }))).toEqual({ ok: true, message: "Aufgabe zurückgeholt" });
    expect(taskAction).toHaveBeenLastCalledWith("t1", "unarchive");
    expect((await setTaskArchivedAction(undefined, form({ archived: "true" }))).ok).toBe(false);
  });

  it("Einzelaktion reicht die Meldung des Servers durch", async () => {
    taskAction.mockRejectedValue(new ServerError(409, "task_active", "Die Aufgabe ist im Status running: erst abbrechen oder pausieren"));
    const r = await setTaskArchivedAction(undefined, form({ taskId: "t1", archived: "true" }));
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("erst abbrechen oder pausieren") });
  });

  it("Sammelaktion: Erfolg, Teilerfolg, leere Auswahl, Serverfehler", async () => {
    bulkArchive.mockResolvedValue({ results: [{ id: "a", ok: true }, { id: "b", ok: true }] });
    expect(await bulkArchiveAction(undefined, form({ ids: ["a", "b"], mode: "unarchive" }))).toEqual({ ok: true, message: "2 Aufgaben zurückgeholt." });
    expect(bulkArchive).toHaveBeenLastCalledWith("unarchive", ["a", "b"]);
    bulkArchive.mockResolvedValue({ results: [{ id: "a", ok: true }, { id: "b", ok: false, error: { code: "task_active", message: "x" } }] });
    const partial = await bulkArchiveAction(undefined, form({ ids: ["a", "b"], mode: "archive" }));
    expect(partial).toMatchObject({ ok: false, error: expect.stringContaining("1 von 2") });
    expect((await bulkArchiveAction(undefined, form({ mode: "archive" }))).ok).toBe(false);
    expect(bulkArchive).toHaveBeenCalledTimes(2);
    bulkArchive.mockRejectedValue(new ServerError(400, "invalid_body", "zu viele"));
    expect((await bulkArchiveAction(undefined, form({ ids: ["a"], mode: "archive" }))).ok).toBe(false);
  });
});
