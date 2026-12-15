import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_CHANNELS, addChannel, parseChannels, removeChannel, splitChannel } from "@/lib/chat-channels";

const api = vi.hoisted(() => ({ getProjectSettings: vi.fn(), listProjects: vi.fn(), patchProjectSettings: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => ({ get: () => null }) }));
vi.mock("@/lib/api", () => api);

const actions = await import("@/app/(app)/projects/[id]/chat-channels-actions");

const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};
const settingsOf = (channels: string | null) => ({ settings: [{ key: "chat.channels", value: channels ?? "", own: channels }] });

describe("Kanal-Liste (reine Funktionen)", () => {
  it("parseChannels trimmt und entfernt Leere und Doppelte", () => {
    expect(parseChannels(" telegram:1 \n\ntelegram:1\r\nslack:C1")).toEqual(["telegram:1", "slack:C1"]);
    expect(parseChannels("")).toEqual([]);
  });

  it("Hinzufügen hängt eine Zeile an; Entfernen lässt den Rest", () => {
    expect(addChannel("", "telegram:-1001")).toEqual({ ok: true, value: "telegram:-1001" });
    expect(addChannel("telegram:-1001", " slack:C1 ")).toEqual({ ok: true, value: "telegram:-1001\nslack:C1" });
    expect(removeChannel("telegram:-1001\nslack:C1", "telegram:-1001")).toBe("slack:C1");
    expect(removeChannel("slack:C1", "slack:C1")).toBe("");
  });

  it("Formatprüfung wie der Server", () => {
    for (const bad of ["", "telegram", "Telegram:1", "telegram:", "1x:abc", "telegram:a b", "telegram:ä"]) expect(addChannel("", bad), bad).toEqual({ ok: false, error: "format" });
    expect(addChannel("", "matrix:room_1@server.org")).toMatchObject({ ok: true });
  });

  it("Doppelte, Höchstzahl und Belegung in einem anderen Projekt", () => {
    expect(addChannel("telegram:1", "telegram:1")).toEqual({ ok: false, error: "duplicate" });
    const full = Array.from({ length: MAX_CHAT_CHANNELS }, (_, i) => `telegram:${i}`).join("\n");
    expect(addChannel(full, "telegram:999")).toEqual({ ok: false, error: "max" });
    expect(addChannel("", "telegram:7", [{ name: "Andere", channels: ["telegram:7"] }])).toEqual({ ok: false, error: "conflict", project: "Andere" });
    expect(addChannel("", "telegram:8", [{ name: "Andere", channels: ["telegram:7"] }])).toMatchObject({ ok: true });
  });

  it("splitChannel trennt Dienst und Kennung am ersten Doppelpunkt", () => {
    expect(splitChannel("matrix:a:b.org")).toEqual({ service: "matrix", id: "a:b.org" });
  });
});

describe("Server Action changeChatChannelAction", () => {
  beforeEach(() => {
    for (const fn of Object.values(api)) fn.mockReset();
    api.listProjects.mockResolvedValue([{ id: "p1", name: "Eins" }, { id: "p2", name: "Zwei" }]);
    api.patchProjectSettings.mockResolvedValue({});
  });

  it("add: schreibt den neuen Wert in chat.channels", async () => {
    api.getProjectSettings.mockImplementation(async (id: string) => settingsOf(id === "p1" ? "telegram:1" : null));
    const r = await actions.changeChatChannelAction(undefined, form({ projectId: "p1", op: "add", channel: "telegram:2" }));
    expect(r.ok).toBe(true);
    expect(api.patchProjectSettings).toHaveBeenCalledWith("p1", { "chat.channels": "telegram:1\ntelegram:2" });
  });

  it("remove: schreibt den Wert ohne den Kanal (leer erlaubt)", async () => {
    api.getProjectSettings.mockResolvedValue(settingsOf("telegram:1"));
    const r = await actions.changeChatChannelAction(undefined, form({ projectId: "p1", op: "remove", channel: "telegram:1" }));
    expect(r.ok).toBe(true);
    expect(api.patchProjectSettings).toHaveBeenCalledWith("p1", { "chat.channels": "" });
  });

  it("Kanal in einem anderen Projekt: Meldung mit dem Projektnamen, nichts gespeichert", async () => {
    api.getProjectSettings.mockImplementation(async (id: string) => settingsOf(id === "p2" ? "telegram:9" : null));
    const r = await actions.changeChatChannelAction(undefined, form({ projectId: "p1", op: "add", channel: "telegram:9" }));
    expect(r.ok).toBe(false);
    expect(r.error).toContain("Zwei");
    expect(api.patchProjectSettings).not.toHaveBeenCalled();
  });

  it("ungültiges Format und fehlende Angaben werden nicht gespeichert", async () => {
    api.getProjectSettings.mockResolvedValue(settingsOf(null));
    expect((await actions.changeChatChannelAction(undefined, form({ projectId: "p1", op: "add", channel: "kaputt" }))).ok).toBe(false);
    expect((await actions.changeChatChannelAction(undefined, form({ projectId: "p1", op: "löschen", channel: "x:1" }))).ok).toBe(false);
    expect(api.patchProjectSettings).not.toHaveBeenCalled();
  });
});
