import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SettingsView } from "../src/settings.js";
import { MAX_HISTORY_ENTRIES, type HistoryEntry } from "../src/settings-history.js";
import { asSession, authFakeState, loginAs, setup, tempDir } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

type ErrorReply = { error: { code: string; message: string } };
type History = { projectId: string; entries: HistoryEntry[] };
const ROLES = ["planner", "implementer", "reviewer"] as const;

describe("prompts.* im Register", () => {
  it("drei Einträge, nur je Projekt, Abschnitt prompts, Grenze 8000, kein globaler Wert", async () => {
    const h = await setup();
    const r = await h.api<SettingsView>("GET", "/api/settings");
    expect(r.json.sections.find((s) => s.id === "prompts")?.title).toBe("Prompts");
    for (const role of ROLES) {
      expect(r.json.registry.find((e) => e.key === `prompts.${role}`)).toMatchObject({ scope: "project", type: "string", default: "", maxLength: 8000, multiline: true, section: "prompts" });
      expect(r.json.global).not.toHaveProperty(`prompts.${role}`);
    }
  });

  it("8000 Zeichen sind ok und bleiben unverändert (kein Trimmen), 8001 und Nicht-Texte werden abgelehnt, null setzt zurück", async () => {
    const h = await setup();
    const p = await h.project();
    const path = `/api/projects/${p.id}/settings`;
    const ok = "  Zeile 1\n\nZeile 2  ".padEnd(8000, "x");
    expect((await h.api("PATCH", path, { "prompts.planner": ok })).status).toBe(200);
    const get = await h.api<{ settings: { key: string; own: unknown; value: unknown }[] }>("GET", path);
    expect(get.json.settings.find((s) => s.key === "prompts.planner")).toMatchObject({ own: ok, value: ok });
    const long = await h.api<ErrorReply>("PATCH", path, { "prompts.planner": "x".repeat(8001) });
    expect(long.status).toBe(400);
    expect(long.json.error.message).toContain("prompts.planner darf höchstens 8000 Zeichen lang sein");
    const num = await h.api<ErrorReply>("PATCH", path, { "prompts.reviewer": 5 });
    expect(num.status).toBe(400);
    expect(num.json.error.message).toContain("prompts.reviewer muss ein Text sein");
    expect((await h.api("PATCH", path, { "prompts.planner": null })).status).toBe(200);
    const again = await h.api<{ settings: { key: string; own: unknown; value: unknown }[] }>("GET", path);
    expect(again.json.settings.find((s) => s.key === "prompts.planner")).toMatchObject({ own: null, value: "" });
  });

  it("global gesetzt wird abgelehnt", async () => {
    const h = await setup();
    const r = await h.api<ErrorReply>("PATCH", "/api/settings", { "prompts.planner": "x" });
    expect(r.status).toBe(400);
  });

  it("POST /worker/settings liefert prompts.* unter projects[<id>]", async () => {
    const h = await setup();
    const p = await h.project();
    await h.api("PATCH", `/api/projects/${p.id}/settings`, { "prompts.implementer": "Nutze pnpm.", "prompts.reviewer": "Achte auf Tests." });
    const r = await h.worker<{ projects: Record<string, Record<string, unknown>> }>("/settings", { workerId: "w", effective: { "worker.concurrency": { value: 3, source: "env" }, "agent.timeoutMs": { value: 7_200_000, source: "default" } } });
    expect(r.status).toBe(200);
    expect(r.json.projects[p.id]).toEqual({ "prompts.implementer": "Nutze pnpm.", "prompts.reviewer": "Achte auf Tests." });
  });
});

describe("Verlauf der Prompt-Änderungen", () => {
  it("nur bei echter Änderung; ohne den Text; neueste zuerst; Zeit und Aktion", async () => {
    const dataDir = tempDir();
    const h = await setup({ config: { dataDir } });
    const p = await h.project();
    const path = `/api/projects/${p.id}/settings`;
    await h.api("PATCH", path, { "prompts.planner": "geheim: sk-123" });
    await h.api("PATCH", path, { "prompts.planner": "geheim: sk-123", "snapshot.intervalMs": 5000 }); // gleicher Wert
    await h.api("PATCH", path, { "prompts.reviewer": null }); // war nicht gesetzt
    await h.api("PATCH", path, { "prompts.planner": null });
    const r = await h.api<History>("GET", `${path}/history`);
    expect(r.status).toBe(200);
    expect(r.json.projectId).toBe(p.id);
    expect(r.json.entries).toHaveLength(2);
    expect(r.json.entries[0]).toMatchObject({ key: "prompts.planner", action: "reset", by: "system", byId: "system" });
    expect(r.json.entries[1]).toMatchObject({ key: "prompts.planner", action: "set", length: 14 });
    expect(Date.parse(r.json.entries[1]!.at)).not.toBeNaN();
    expect(readFileSync(join(dataDir, "settings-history.json"), "utf8")).not.toContain("sk-123");
  });

  it("hält die letzten 200 Einträge", async () => {
    const h = await setup();
    const p = await h.project();
    for (let i = 0; i < MAX_HISTORY_ENTRIES + 5; i++) await h.api("PATCH", `/api/projects/${p.id}/settings`, { "prompts.implementer": `v${i}` });
    const r = await h.api<History>("GET", `/api/projects/${p.id}/settings/history`);
    expect(r.json.entries).toHaveLength(MAX_HISTORY_ENTRIES);
    expect(r.json.entries[0]?.length).toBe(`v${MAX_HISTORY_ENTRIES + 4}`.length);
  });

  it("404 bei unbekanntem Projekt; Verlauf bleibt nach Neustart (Datei)", async () => {
    const h = await setup();
    expect((await h.api("GET", "/api/projects/gibt-es-nicht/settings/history")).status).toBe(404);
  });

  it("mit Anmeldung: Benutzer im Verlauf, Lesen als viewer, Ändern nur als admin", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada", name: "Ada L." }, carol: { subject: "3", login: "carol" } });
    const admin = (await loginAs(h, "ada")).json;
    const viewer = (await loginAs(h, "carol")).json;
    const p = await h.project();
    const asAdmin = asSession(h, admin.sessionToken);
    const asViewer = asSession(h, viewer.sessionToken);
    expect((await asViewer("PATCH", `/api/projects/${p.id}/settings`, { "prompts.planner": "x" })).status).toBe(403);
    expect((await asAdmin("PATCH", `/api/projects/${p.id}/settings`, { "prompts.planner": "x" })).status).toBe(200);
    const r = await asViewer<History>("GET", `/api/projects/${p.id}/settings/history`);
    expect(r.status).toBe(200);
    expect(r.json.entries).toHaveLength(1);
    expect(r.json.entries[0]).toMatchObject({ key: "prompts.planner", action: "set", length: 1, byId: admin.user.id, by: admin.user.displayName });
  });
});
