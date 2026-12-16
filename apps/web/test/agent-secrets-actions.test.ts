import { beforeEach, describe, expect, it, vi } from "vitest";

const api = { putAgentSecret: vi.fn(), deleteAgentSecret: vi.fn(), testAgentSecret: vi.fn() };
const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  putAgentSecret: (...a: unknown[]) => api.putAgentSecret(...a),
  deleteAgentSecret: (...a: unknown[]) => api.deleteAgentSecret(...a),
  testAgentSecret: (...a: unknown[]) => api.testAgentSecret(...a),
}));

const { setAgentSecretAction, deleteAgentSecretAction, testAgentSecretAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
/** Beispielwert nur zur Laufzeit zusammengesetzt */
const SECRET = ["tok", "beispiel", "z".repeat(20)].join("-");

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  revalidatePath.mockReset();
});

describe("setAgentSecretAction", () => {
  it("global: ruft die Route ohne Projekt, lädt die Agentenseite neu, der Wert steht nicht im Zustand", async () => {
    api.putAgentSecret.mockResolvedValue({ name: "CLAUDE_CODE_OAUTH_TOKEN", scope: "global", updatedBy: "ada", updatedAt: "x" });
    const r = await setAgentSecretAction(undefined, form({ name: "CLAUDE_CODE_OAUTH_TOKEN", value: SECRET }));
    expect(r.ok).toBe(true);
    expect(api.putAgentSecret).toHaveBeenCalledWith("CLAUDE_CODE_OAUTH_TOKEN", SECRET, undefined);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/agents");
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("Projekt: ruft die Projekt-Route und lädt die Projektseite neu", async () => {
    api.putAgentSecret.mockResolvedValue({});
    await setAgentSecretAction(undefined, form({ name: "CODEX_AUTH_JSON", value: SECRET, projectId: "p1" }));
    expect(api.putAgentSecret).toHaveBeenCalledWith("CODEX_AUTH_JSON", SECRET, "p1");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p1");
  });

  it("leerer Wert oder Name: kein Aufruf", async () => {
    expect((await setAgentSecretAction(undefined, form({ name: "N", value: "  " }))).ok).toBe(false);
    expect((await setAgentSecretAction(undefined, form({ name: "", value: SECRET }))).ok).toBe(false);
    expect(api.putAgentSecret).not.toHaveBeenCalled();
  });

  it.each([
    [503, "secrets_unavailable", "QUINE_SECRETS_KEY"],
    [400, "agent_secret_invalid", "abgelehnt"],
    [404, "agent_secret_unknown", "keinem geladenen"],
    [403, "forbidden", "Berechtigung"],
  ])("Fehler %s %s wird übersetzt, ohne Serverdetails und ohne Wert", async (status, code, part) => {
    api.putAgentSecret.mockRejectedValue(new ServerError(status, code, `Server sagt ${SECRET}`, [SECRET]));
    const r = await setAgentSecretAction(undefined, form({ name: "N", value: SECRET }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain(part);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("schreibt den Wert nicht ins Log", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    api.putAgentSecret.mockRejectedValue(new ServerError(400, "agent_secret_invalid", SECRET));
    await setAgentSecretAction(undefined, form({ name: "N", value: SECRET }));
    for (const s of spies) {
      expect(JSON.stringify(s.mock.calls)).not.toContain(SECRET);
      s.mockRestore();
    }
  });
});

describe("deleteAgentSecretAction", () => {
  it("ohne Bestätigung abgewiesen", async () => {
    const r = await deleteAgentSecretAction(undefined, form({ name: "N" }));
    expect(r.ok).toBe(false);
    expect(api.deleteAgentSecret).not.toHaveBeenCalled();
  });

  it("global und Projekt rufen die richtige Route", async () => {
    api.deleteAgentSecret.mockResolvedValue(undefined);
    expect((await deleteAgentSecretAction(undefined, form({ name: "N", confirm: "yes" }))).ok).toBe(true);
    expect(api.deleteAgentSecret).toHaveBeenLastCalledWith("N", undefined);
    expect(revalidatePath).toHaveBeenLastCalledWith("/admin/agents");
    await deleteAgentSecretAction(undefined, form({ name: "N", confirm: "yes", projectId: "p1" }));
    expect(api.deleteAgentSecret).toHaveBeenLastCalledWith("N", "p1");
    expect(revalidatePath).toHaveBeenLastCalledWith("/projects/p1");
  });

  it("Fehler 404 und 503 werden übersetzt", async () => {
    api.deleteAgentSecret.mockRejectedValue(new ServerError(404, "agent_secret_unknown", "x"));
    expect((await deleteAgentSecretAction(undefined, form({ name: "N", confirm: "yes" }))).error).toContain("keinem geladenen");
    api.deleteAgentSecret.mockRejectedValue(new ServerError(503, "secrets_unavailable", "x"));
    expect((await deleteAgentSecretAction(undefined, form({ name: "N", confirm: "yes" }))).error).toContain("QUINE_SECRETS_KEY");
  });
});

describe("testAgentSecretAction", () => {
  it("gibt nur ok und Art der Prüfung zurück, global und im Projekt", async () => {
    api.testAgentSecret.mockResolvedValue({ ok: true, mode: "format", extra: SECRET });
    const r = await testAgentSecretAction(undefined, form({ name: "N" }));
    expect(r).toEqual({ ok: true, name: "N", test: { ok: true, mode: "format" } });
    expect(api.testAgentSecret).toHaveBeenLastCalledWith("N", undefined);
    await testAgentSecretAction(undefined, form({ name: "N", projectId: "p1" }));
    expect(api.testAgentSecret).toHaveBeenLastCalledWith("N", "p1");
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("Fehler 503 und 403 werden übersetzt", async () => {
    api.testAgentSecret.mockRejectedValue(new ServerError(503, "secrets_unavailable", "x"));
    expect((await testAgentSecretAction(undefined, form({ name: "N" }))).error).toContain("QUINE_SECRETS_KEY");
    api.testAgentSecret.mockRejectedValue(new ServerError(403, "forbidden", "x"));
    expect((await testAgentSecretAction(undefined, form({ name: "N" }))).error).toContain("Berechtigung");
  });
});
