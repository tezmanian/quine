import { beforeEach, describe, expect, it, vi } from "vitest";

const api = { createAutomation: vi.fn(), updateAutomation: vi.fn(), deleteAutomation: vi.fn(), runAutomation: vi.fn() };
const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  createAutomation: (...a: unknown[]) => api.createAutomation(...a),
  updateAutomation: (...a: unknown[]) => api.updateAutomation(...a),
  deleteAutomation: (...a: unknown[]) => api.deleteAutomation(...a),
  runAutomation: (...a: unknown[]) => api.runAutomation(...a),
}));

const { saveAutomationAction, toggleAutomationAction, deleteAutomationAction, runAutomationAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
/** Beispielwert nur zur Laufzeit zusammengesetzt */
const SECRET = ["tok", "beispiel", "z".repeat(20)].join("-");
const fields = { projectId: "p1", name: "Audit", trigger: "daily", command: "pnpm audit --json", format: "npm-audit", timeoutMinutes: "10" };

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  revalidatePath.mockReset();
});

describe("saveAutomationAction", () => {
  it("Anlegen: POST ohne enabled, Projektseite wird neu geladen", async () => {
    api.createAutomation.mockResolvedValue({});
    const r = await saveAutomationAction(undefined, form(fields));
    expect(r.ok).toBe(true);
    expect(api.createAutomation).toHaveBeenCalledWith("p1", { name: "Audit", type: "audit", trigger: { kind: "schedule", every: "daily" }, command: "pnpm audit --json", format: "npm-audit", timeoutMinutes: 10 });
    expect(api.updateAutomation).not.toHaveBeenCalled();
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p1");
  });

  it("Ändern: PATCH ohne Typ", async () => {
    api.updateAutomation.mockResolvedValue({});
    const r = await saveAutomationAction(undefined, form({ ...fields, automationId: "a1", trigger: "after-merge" }));
    expect(r.ok).toBe(true);
    const [project, id, body] = api.updateAutomation.mock.calls[0]!;
    expect([project, id]).toEqual(["p1", "a1"]);
    expect(body).toMatchObject({ name: "Audit", trigger: { kind: "after-merge" }, format: "npm-audit" });
    expect(body).not.toHaveProperty("type");
    expect(api.createAutomation).not.toHaveBeenCalled();
  });

  it("ungültige Eingabe: kein Aufruf", async () => {
    const r = await saveAutomationAction(undefined, form({ ...fields, command: " " }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Befehl");
    expect((await saveAutomationAction(undefined, form({ ...fields, projectId: "" }))).ok).toBe(false);
    expect(api.createAutomation).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it.each([
    [400, "invalid_request", "abgelehnt"],
    [403, "forbidden", "Berechtigung"],
    [404, "not_found", "gibt es nicht"],
    [409, "automation_name_taken", "vergeben"],
    [429, "rate_limited", "Zu viele"],
  ])("Fehler %s %s wird übersetzt, ohne Serverdetails", async (status, code, part) => {
    api.createAutomation.mockRejectedValue(new ServerError(status, code, `Server sagt ${SECRET}`, [SECRET]));
    const r = await saveAutomationAction(undefined, form(fields));
    expect(r.ok).toBe(false);
    expect(r.error).toContain(part);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("toggleAutomationAction", () => {
  it("einschalten und ausschalten per PATCH", async () => {
    api.updateAutomation.mockResolvedValue({});
    expect((await toggleAutomationAction(undefined, form({ projectId: "p1", automationId: "a1", enabled: "yes" }))).ok).toBe(true);
    expect(api.updateAutomation).toHaveBeenLastCalledWith("p1", "a1", { enabled: true });
    await toggleAutomationAction(undefined, form({ projectId: "p1", automationId: "a1", enabled: "no" }));
    expect(api.updateAutomation).toHaveBeenLastCalledWith("p1", "a1", { enabled: false });
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p1");
  });
  it("ungültiger Wert: kein Aufruf; 403 wird übersetzt", async () => {
    expect((await toggleAutomationAction(undefined, form({ projectId: "p1", automationId: "a1", enabled: "maybe" }))).ok).toBe(false);
    expect(api.updateAutomation).not.toHaveBeenCalled();
    api.updateAutomation.mockRejectedValue(new ServerError(403, "forbidden", "x"));
    expect((await toggleAutomationAction(undefined, form({ projectId: "p1", automationId: "a1", enabled: "yes" }))).error).toContain("Berechtigung");
  });
});

describe("deleteAutomationAction", () => {
  it("ohne Bestätigung abgewiesen", async () => {
    const r = await deleteAutomationAction(undefined, form({ projectId: "p1", automationId: "a1" }));
    expect(r.ok).toBe(false);
    expect(api.deleteAutomation).not.toHaveBeenCalled();
  });
  it("mit Bestätigung: DELETE und Revalidate; 404 wird übersetzt", async () => {
    api.deleteAutomation.mockResolvedValue(undefined);
    expect((await deleteAutomationAction(undefined, form({ projectId: "p1", automationId: "a1", confirm: "yes" }))).ok).toBe(true);
    expect(api.deleteAutomation).toHaveBeenCalledWith("p1", "a1");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p1");
    api.deleteAutomation.mockRejectedValue(new ServerError(404, "not_found", "x"));
    expect((await deleteAutomationAction(undefined, form({ projectId: "p1", automationId: "a1", confirm: "yes" }))).error).toContain("gibt es nicht");
  });
});

describe("runAutomationAction", () => {
  it("löst aus und lädt neu", async () => {
    api.runAutomation.mockResolvedValue({ requestedAt: "x" });
    expect((await runAutomationAction(undefined, form({ projectId: "p1", automationId: "a1" }))).ok).toBe(true);
    expect(api.runAutomation).toHaveBeenCalledWith("p1", "a1");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p1");
  });
  it.each([
    [409, "automations_disabled", "nicht eingeschaltet"],
    [409, "automation_disabled", "ausgeschaltet"],
    [409, "automation_running", "läuft oder wartet"],
  ])("Konflikt %s %s", async (status, code, part) => {
    api.runAutomation.mockRejectedValue(new ServerError(status, code, "x"));
    expect((await runAutomationAction(undefined, form({ projectId: "p1", automationId: "a1" }))).error).toContain(part);
  });
});
