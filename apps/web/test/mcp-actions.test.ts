import { beforeEach, describe, expect, it, vi } from "vitest";

const api = {
  listMcpServers: vi.fn(),
  putMcpServer: vi.fn(),
  deleteMcpServer: vi.fn(),
  adoptMcpTemplate: vi.fn(),
  listMcpTemplates: vi.fn(),
  putMcpTemplate: vi.fn(),
  deleteMcpTemplate: vi.fn(),
  requestMcpTest: vi.fn(),
  getMcpTest: vi.fn(),
  putSecret: vi.fn(),
  deleteSecret: vi.fn(),
};
const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  listMcpServers: (...a: unknown[]) => api.listMcpServers(...a),
  putMcpServer: (...a: unknown[]) => api.putMcpServer(...a),
  deleteMcpServer: (...a: unknown[]) => api.deleteMcpServer(...a),
  adoptMcpTemplate: (...a: unknown[]) => api.adoptMcpTemplate(...a),
  listMcpTemplates: (...a: unknown[]) => api.listMcpTemplates(...a),
  putMcpTemplate: (...a: unknown[]) => api.putMcpTemplate(...a),
  deleteMcpTemplate: (...a: unknown[]) => api.deleteMcpTemplate(...a),
  requestMcpTest: (...a: unknown[]) => api.requestMcpTest(...a),
  getMcpTest: (...a: unknown[]) => api.getMcpTest(...a),
  putSecret: (...a: unknown[]) => api.putSecret(...a),
  deleteSecret: (...a: unknown[]) => api.deleteSecret(...a),
}));

const { saveMcpTemplateAction, deleteMcpTemplateAction, saveMcpServerAction, deleteMcpServerAction, adoptMcpTemplateAction, testMcpServerAction, setSecretAction, deleteSecretAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const SECRET = "ghp_SUPER-geheimer-Wert-12345";

beforeEach(() => {
  for (const f of Object.values(api)) f.mockReset();
  revalidatePath.mockReset();
  api.listMcpServers.mockResolvedValue({ projectId: "p", servers: [], limit: 10 });
});

describe("saveMcpServerAction", () => {
  const ok = { projectId: "p", isNew: "yes", id: "gh", name: "GitHub", kind: "http", url: "https://api.github.com/mcp", headers: "Authorization=Bearer secret:gh", network: "api.github.com", tools: "read", enabled: "on" };

  it("baut den Server aus dem Formular, speichert und lädt die Seite neu", async () => {
    api.putMcpServer.mockResolvedValue({});
    const r = await saveMcpServerAction(undefined, form(ok));
    expect(r.ok).toBe(true);
    expect(api.putMcpServer).toHaveBeenCalledWith("p", expect.objectContaining({ id: "gh", kind: "http", url: "https://api.github.com/mcp", headers: { Authorization: "Bearer secret:gh" }, enabled: true, internal: false }));
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p");
  });

  it("Vorabprüfung: ohne Aufruf, mit Problemen je Feld", async () => {
    const r = await saveMcpServerAction(undefined, form({ ...ok, network: "example.org" }));
    expect(r.ok).toBe(false);
    expect(api.putMcpServer).not.toHaveBeenCalled();
    expect(r.fieldProblems?.["network"]?.[0]).toContain("api.github.com");
  });

  it("zeigt die Probleme des Servers (mcp_invalid) immer an", async () => {
    api.putMcpServer.mockRejectedValue(new ServerError(400, "mcp_invalid", "ungültig", { problems: ["url: Ziel ist intern", "headers X: Zugangsdaten gehören in den Tresor"] }));
    const r = await saveMcpServerAction(undefined, form(ok));
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(expect.arrayContaining(["url: Ziel ist intern", "headers X: Zugangsdaten gehören in den Tresor"]));
    expect(r.fieldProblems?.["url"]).toEqual(["url: Ziel ist intern"]);
  });
});

describe("deleteMcpServerAction", () => {
  it("löscht und lädt neu", async () => {
    api.deleteMcpServer.mockResolvedValue(undefined);
    expect((await deleteMcpServerAction(undefined, form({ projectId: "p", serverId: "gh" }))).ok).toBe(true);
    expect(api.deleteMcpServer).toHaveBeenCalledWith("p", "gh");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p");
  });

  it("409 mcp_conflict nennt die Agenten", async () => {
    api.deleteMcpServer.mockRejectedValue(new ServerError(409, "mcp_conflict", "Der Server ist noch Agenten zugeordnet: planer, build"));
    const r = await deleteMcpServerAction(undefined, form({ projectId: "p", serverId: "gh" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("planer, build");
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("adoptMcpTemplateAction", () => {
  it("nennt fehlende Geheimnisse", async () => {
    api.adoptMcpTemplate.mockResolvedValue({ server: { id: "gh", name: "GitHub" }, missingSecrets: ["gh_token"] });
    const r = await adoptMcpTemplateAction(undefined, form({ projectId: "p", templateId: "github" }));
    expect(api.adoptMcpTemplate).toHaveBeenCalledWith("p", { templateId: "github" });
    expect(r.ok).toBe(true);
    expect(r.missingSecrets).toEqual(["gh_token"]);
    expect(r.message).toContain("gh_token");
  });
  it("neue Kennung wird mitgeschickt", async () => {
    api.adoptMcpTemplate.mockResolvedValue({ server: { id: "gh2", name: "GitHub" }, missingSecrets: [] });
    await adoptMcpTemplateAction(undefined, form({ projectId: "p", templateId: "github", id: " gh2 " }));
    expect(api.adoptMcpTemplate).toHaveBeenCalledWith("p", { templateId: "github", id: "gh2" });
  });
});

describe("testMcpServerAction", () => {
  it("request fordert an und fragt danach ab; poll fragt nur ab", async () => {
    api.requestMcpTest.mockResolvedValue({ id: "t1", status: "pending", requestedAt: "x" });
    api.getMcpTest.mockResolvedValue({ status: "pending", id: "t1" });
    const a = await testMcpServerAction(undefined, form({ projectId: "p", serverId: "gh", step: "request" }));
    expect(a.test?.status).toBe("pending");
    expect(api.requestMcpTest).toHaveBeenCalledWith("p", "gh");
    api.getMcpTest.mockResolvedValue({ status: "done", result: { ok: true, tools: [{ name: "a", readOnly: true }] } });
    const b = await testMcpServerAction(undefined, form({ projectId: "p", serverId: "gh", step: "poll" }));
    expect(b.test?.result?.tools).toEqual([{ name: "a", readOnly: true }]);
    expect(api.requestMcpTest).toHaveBeenCalledTimes(1);
  });
});

describe("Geheimnisse", () => {
  it("setSecretAction schickt den Wert nur an den Server; er steht in keinem Ergebnis", async () => {
    api.putSecret.mockResolvedValue({ scope: "global", name: "gh", updatedBy: "ada", updatedAt: "x" });
    const r = await setSecretAction(undefined, form({ scope: "global", name: "gh", value: SECRET }));
    expect(api.putSecret).toHaveBeenCalledWith("global", "gh", SECRET);
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r)).not.toContain(SECRET);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/secrets");
  });

  it("ungültiger Name oder leerer Wert: kein Aufruf, der Wert bleibt aus dem Ergebnis", async () => {
    const a = await setSecretAction(undefined, form({ scope: "global", name: "bad name", value: SECRET }));
    expect(a.ok).toBe(false);
    expect(JSON.stringify(a)).not.toContain(SECRET);
    const b = await setSecretAction(undefined, form({ scope: "global", name: "gh", value: "" }));
    expect(b.fieldErrors?.["value"]).toBeTruthy();
    expect(api.putSecret).not.toHaveBeenCalled();
  });

  it("503 secrets_unavailable: verständlicher Hinweis auf QUINE_SECRETS_KEY, ohne Wert", async () => {
    api.putSecret.mockRejectedValue(new ServerError(503, "secrets_unavailable", "kein Schlüssel"));
    const r = await setSecretAction(undefined, form({ scope: "global", name: "gh", value: SECRET }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("QUINE_SECRETS_KEY");
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("Fehler des Servers bleiben frei vom Wert, auch ein unerwarteter", async () => {
    api.putSecret.mockRejectedValue(new Error(`kaputt ${SECRET}`));
    const r = await setSecretAction(undefined, form({ scope: "global", name: "gh", value: SECRET }));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("deleteSecretAction verlangt die Bestätigung; 409 secret_in_use nennt die Server", async () => {
    const no = await deleteSecretAction(undefined, form({ scope: "global", name: "gh" }));
    expect(no.ok).toBe(false);
    expect(api.deleteSecret).not.toHaveBeenCalled();
    api.deleteSecret.mockRejectedValue(new ServerError(409, "secret_in_use", "Das Geheimnis wird noch verwendet: gh, fs"));
    const used = await deleteSecretAction(undefined, form({ scope: "global", name: "gh", confirm: "yes" }));
    expect(used.error).toContain("gh, fs");
    api.deleteSecret.mockResolvedValue(undefined);
    const done = await deleteSecretAction(undefined, form({ scope: "global", name: "gh", confirm: "yes" }));
    expect(done.ok).toBe(true);
    expect(api.deleteSecret).toHaveBeenLastCalledWith("global", "gh");
  });
});

describe("saveMcpTemplateAction / deleteMcpTemplateAction", () => {
  const ok = { isNew: "yes", id: "gh", name: "GitHub", kind: "http", url: "https://api.github.com/mcp", headers: "Authorization=Bearer secret:gh", network: "api.github.com", tools: "read", enabled: "on" };

  beforeEach(() => {
    api.listMcpTemplates.mockResolvedValue({ templates: [] });
  });

  it("legt eine Vorlage an und lädt Geheimnis- und Projektseiten neu", async () => {
    api.putMcpTemplate.mockResolvedValue({});
    const r = await saveMcpTemplateAction(undefined, form(ok));
    expect(r.ok).toBe(true);
    expect(api.putMcpTemplate).toHaveBeenCalledWith(expect.objectContaining({ id: "gh", headers: { Authorization: "Bearer secret:gh" } }));
    expect(revalidatePath).toHaveBeenCalledWith("/admin/secrets");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/[id]", "page");
  });

  it("Vorabprüfung: ohne Aufruf, mit Problemen je Feld; belegte Kennung bei neuer Vorlage", async () => {
    api.listMcpTemplates.mockResolvedValue({ templates: [{ id: "gh" }] });
    const r = await saveMcpTemplateAction(undefined, form(ok));
    expect(r.ok).toBe(false);
    expect(r.fieldProblems?.["id"]).toBeDefined();
    expect(api.putMcpTemplate).not.toHaveBeenCalled();
  });

  it("ändern: bekannte Kennung ist kein Problem; zehn Vorlagen sind keine Grenze", async () => {
    api.listMcpTemplates.mockResolvedValue({ templates: Array.from({ length: 12 }, (_, i) => ({ id: i === 0 ? "gh" : `t${i}` })) });
    api.putMcpTemplate.mockResolvedValue({});
    expect((await saveMcpTemplateAction(undefined, form({ ...ok, isNew: "no" }))).ok).toBe(true);
  });

  it("Serverfehler 409 und mcp_invalid; kein Geheimniswert im Zustand", async () => {
    api.putMcpTemplate.mockRejectedValueOnce(new ServerError(400, "mcp_invalid", "ungültig", { problems: ["url: Ziel ist intern"] }));
    const r = await saveMcpTemplateAction(undefined, form({ ...ok, env: `TOKEN=${SECRET}` }));
    expect(r.ok).toBe(false);
    expect(r.problems).toContain("url: Ziel ist intern");
    api.putMcpTemplate.mockRejectedValueOnce(new ServerError(409, "mcp_conflict", "Konflikt: Planer"));
    const c = await saveMcpTemplateAction(undefined, form(ok));
    expect(c.ok).toBe(false);
    expect(JSON.stringify([r, c])).not.toContain(SECRET);
  });

  it("Löschen nur mit Bestätigung", async () => {
    api.deleteMcpTemplate.mockResolvedValue(undefined);
    expect((await deleteMcpTemplateAction(undefined, form({ templateId: "gh", confirm: "no" }))).ok).toBe(false);
    expect(api.deleteMcpTemplate).not.toHaveBeenCalled();
    expect((await deleteMcpTemplateAction(undefined, form({ templateId: "" }))).ok).toBe(false);
    expect((await deleteMcpTemplateAction(undefined, form({ templateId: "gh", confirm: "yes" }))).ok).toBe(true);
    expect(api.deleteMcpTemplate).toHaveBeenCalledWith("gh");
    expect(revalidatePath).toHaveBeenCalledWith("/admin/secrets");
  });
});
