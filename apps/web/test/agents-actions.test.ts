import { beforeEach, describe, expect, it, vi } from "vitest";

const putProjectAgents = vi.fn();
const getProjectAgents = vi.fn();
const putAgentDefaults = vi.fn();
const revalidatePath = vi.fn();
const listPlugins = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...a: unknown[]) => revalidatePath(...a) }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({
  putProjectAgents: (...a: unknown[]) => putProjectAgents(...a),
  getProjectAgents: (...a: unknown[]) => getProjectAgents(...a),
  putAgentDefaults: (...a: unknown[]) => putAgentDefaults(...a),
  listPlugins: (...a: unknown[]) => listPlugins(...a),
}));

const { arrangeAgentAction, saveAgentDefaultsAction } = await import("@/app/actions");
const { ServerError } = await import("@/lib/server-client");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

const defaults = Object.fromEntries(
  ["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"].map((r) => [r, { name: r, plugin: "agent-claude-code", model: "", effort: "", focus: "", prompt: "", skills: "all", invokeSkills: true, subagents: "off", maxSubagents: 3, mcpServers: [], enabled: true }]),
);
const agent = (id: string, role: string) => ({ ...(defaults as Record<string, object>)[role], id, role, hash: "h", overridden: [] });

beforeEach(() => {
  putProjectAgents.mockReset();
  getProjectAgents.mockReset();
  putAgentDefaults.mockReset();
  revalidatePath.mockReset();
  listPlugins.mockReset();
  listPlugins.mockResolvedValue([]);
  getProjectAgents.mockResolvedValue({ projectId: "p", version: "neu", inherited: false, agents: [agent("a", "planner"), agent("b", "planner")], defaults, problems: [], skillSources: { paths: [], names: [] } });
});

describe("Agenten-Aktionen: Version", () => {
  it("arrangeAgentAction reicht die Version aus dem Formular durch, nicht die des erneuten GET", async () => {
    putProjectAgents.mockResolvedValue({});
    const r = await arrangeAgentAction(undefined, form({ projectId: "p", agentId: "b", direction: "up", version: "alt" }));
    expect(r.ok).toBe(true);
    expect(putProjectAgents).toHaveBeenCalledWith("p", expect.any(Array), "alt");
  });

  it("ohne Version im Formular wird ohne Version gespeichert", async () => {
    putProjectAgents.mockResolvedValue({});
    await arrangeAgentAction(undefined, form({ projectId: "p", agentId: "b", direction: "up" }));
    expect(putProjectAgents).toHaveBeenCalledWith("p", expect.any(Array), undefined);
  });

  it("409 agents_changed ergibt den eigenen Text und lädt die Seite neu", async () => {
    putProjectAgents.mockRejectedValue(new ServerError(409, "agents_changed", "Die Agentenliste wurde inzwischen geändert."));
    const r = await arrangeAgentAction(undefined, form({ projectId: "p", agentId: "b", direction: "up", version: "alt" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("von jemand anderem geändert");
    expect(revalidatePath).toHaveBeenCalledWith("/projects/p");
  });

  it("saveAgentDefaultsAction reicht die Version weiter und zeigt bei 409 den Hinweis", async () => {
    putAgentDefaults.mockResolvedValue({});
    const values = { role: "implementer", name: "Developer", plugin: "agent-claude-code", skills: "all", maxSubagents: "0", version: "v1" };
    expect((await saveAgentDefaultsAction(undefined, form(values))).ok).toBe(true);
    expect(putAgentDefaults).toHaveBeenCalledWith({ implementer: expect.any(Object) }, "v1");
    putAgentDefaults.mockRejectedValue(new ServerError(409, "agents_changed", "x"));
    const r = await saveAgentDefaultsAction(undefined, form(values));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("von jemand anderem geändert");
    expect(revalidatePath).toHaveBeenCalledWith("/admin/agents");
  });
});

describe("Agenten-Aktionen: MCP-Server", () => {

  it("saveAgentAction speichert die Mehrfachauswahl als Überschreibung und lässt eine leere Auswahl entfallen", async () => {
    const { saveAgentAction: save } = await import("@/app/actions");
    putProjectAgents.mockResolvedValue({});
    // Zwei aktive Planer: der Schwerpunkt ist Pflicht, also bekommen beide einen
    getProjectAgents.mockResolvedValue({ projectId: "p", version: "neu", inherited: false, agents: [{ ...agent("a", "planner"), focus: "Backend" }, { ...agent("b", "planner"), focus: "Frontend" }], defaults, problems: [], skillSources: { paths: [], names: [] } });
    const f = new FormData();
    f.set("projectId", "p");
    f.set("agentId", "a");
    f.set("fields", "mcpServers");
    f.append("mcpServers", "gh");
    f.append("mcpServers", "fs");
    const first = await save(undefined, f);
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
    const list = putProjectAgents.mock.calls[0]?.[1] as { id: string; mcpServers?: string[] }[];
    expect(list.find((e) => e.id === "a")?.mcpServers).toEqual(["gh", "fs"]);

    putProjectAgents.mockClear();
    const none = new FormData();
    none.set("projectId", "p");
    none.set("agentId", "a");
    none.set("fields", "mcpServers");
    expect((await save(undefined, none)).ok).toBe(true);
    expect((putProjectAgents.mock.calls[0]?.[1] as { id: string; mcpServers?: string[] }[]).find((e) => e.id === "a")).not.toHaveProperty("mcpServers");
  });

  it("mehr als 5 Server werden abgelehnt, ohne den Server aufzurufen", async () => {
    const { saveAgentAction: save } = await import("@/app/actions");
    putProjectAgents.mockClear();
    const f = new FormData();
    f.set("projectId", "p");
    f.set("agentId", "a");
    f.set("fields", "mcpServers");
    for (const s of ["a", "b", "c", "d", "e", "f"]) f.append("mcpServers", s);
    const r = await save(undefined, f);
    expect(r.ok).toBe(false);
    expect(r.fieldErrors?.["mcpServers"]).toContain("5");
    expect(putProjectAgents).not.toHaveBeenCalled();
  });
});

describe("Agenten-Aktionen: Subagents", () => {
  const withCaps = (subagents: boolean) => listPlugins.mockResolvedValue([{ name: "agent-claude-code", extensionPoint: "agent", status: "loaded", capabilities: { subagents } }]);
  const setup = (role: string) => getProjectAgents.mockResolvedValue({ projectId: "p", version: "neu", inherited: false, agents: [agent("a", role)], defaults, problems: [], skillSources: { paths: [], names: [] } });
  const send = async (fields: string, extra: Record<string, string>) => {
    const { saveAgentAction: save } = await import("@/app/actions");
    return save(undefined, form({ projectId: "p", agentId: "a", fields, ...extra }));
  };

  it("maxSubagents 5 ergibt den Feldfehler 1 bis 4", async () => {
    withCaps(true);
    setup("planner");
    const r = await send("maxSubagents", { maxSubagents: "5" });
    expect(r.ok).toBe(false);
    expect(r.fieldErrors?.["maxSubagents"]).toContain("1 bis 4");
    expect(putProjectAgents).not.toHaveBeenCalled();
  });

  it("maxSubagents 4 wird gespeichert", async () => {
    withCaps(true);
    setup("planner");
    putProjectAgents.mockResolvedValue({});
    const r = await send("subagents,maxSubagents", { subagents: "on", maxSubagents: "4" });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    const list = putProjectAgents.mock.calls[0]?.[1] as { id: string; subagents?: string; maxSubagents?: number }[];
    expect(list[0]).toMatchObject({ subagents: "on", maxSubagents: 4 });
  });

  it("Rolle ohne Subagents: Felder werden nicht in den Eintrag geschrieben", async () => {
    withCaps(true);
    setup("implementer");
    putProjectAgents.mockResolvedValue({});
    const r = await send("name", { name: "Neu" });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    const list = putProjectAgents.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(list[0]).not.toHaveProperty("subagents");
    expect(list[0]).not.toHaveProperty("maxSubagents");
  });

  it("implementer mit gespeichertem subagents on: Speichern eines anderen Feldes gelingt und schreibt on nicht", async () => {
    withCaps(true);
    getProjectAgents.mockResolvedValue({ projectId: "p", version: "neu", inherited: false, agents: [{ ...agent("a", "implementer"), subagents: "on", overridden: ["subagents"] }], defaults, problems: [], skillSources: { paths: [], names: [] } });
    putProjectAgents.mockResolvedValue({});
    const r = await send("name", { name: "Neu" });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    const list = putProjectAgents.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(list[0]?.["subagents"]).not.toBe("on");
  });

  it("Rolle ohne Subagents: subagents on im Formular wird abgelehnt", async () => {
    withCaps(true);
    setup("implementer");
    const r = await send("subagents", { subagents: "on" });
    expect(r.ok).toBe(false);
    expect(r.fieldErrors?.["subagents"]).toBeDefined();
    expect(putProjectAgents).not.toHaveBeenCalled();
  });

  it("ohne Fähigkeit des Plugins werden die Felder nicht geschrieben", async () => {
    withCaps(false);
    setup("planner");
    putProjectAgents.mockResolvedValue({});
    await send("name,subagents,maxSubagents", { name: "Neu", subagents: "on", maxSubagents: "2" });
    const list = putProjectAgents.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(list[0]).not.toHaveProperty("subagents");
  });

  const overridden = (role: string) => getProjectAgents.mockResolvedValue({ projectId: "p", version: "neu", inherited: false, agents: [{ ...agent("a", role), subagents: "on", maxSubagents: 2, overridden: ["subagents", "maxSubagents"] }], defaults, problems: [], skillSources: { paths: [], names: [] } });

  it("listPlugins schlägt fehl: Überschreibung von subagents/maxSubagents bleibt beim Speichern eines anderen Feldes", async () => {
    listPlugins.mockRejectedValue(new Error("down"));
    overridden("planner");
    putProjectAgents.mockResolvedValue({});
    const r = await send("name", { name: "Neu" });
    expect(r, JSON.stringify(r)).toMatchObject({ ok: true });
    const list = putProjectAgents.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(list[0]).toMatchObject({ subagents: "on", maxSubagents: 2 });
  });

  it("Plugin nicht gefunden: Überschreibung bleibt", async () => {
    listPlugins.mockResolvedValue([]);
    overridden("reviewer");
    putProjectAgents.mockResolvedValue({});
    await send("name", { name: "Neu" });
    const list = putProjectAgents.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(list[0]).toMatchObject({ subagents: "on", maxSubagents: 2 });
  });

  it("capabilities.subagents false verwirft die Überschreibung weiterhin", async () => {
    withCaps(false);
    overridden("planner");
    putProjectAgents.mockResolvedValue({});
    await send("name", { name: "Neu" });
    const list = putProjectAgents.mock.calls[0]?.[1] as Record<string, unknown>[];
    expect(list[0]).not.toHaveProperty("maxSubagents");
  });
});
