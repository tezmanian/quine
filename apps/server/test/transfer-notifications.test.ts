import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./helpers.js";
import { exportAll, runImport, upload } from "./import-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "ab".repeat(32);
const WEBHOOK_VALUE = "https://hooks.slack.com/services/T000/B000/XXXXXXXXXXXXXXXX";
const TOKEN_VALUE = "ghp_supergeheimerwert1234567890abc";

type Exported = { global?: { notificationTemplates?: { id: string }[] }; projects: { notificationTargets?: Record<string, unknown>[] }[] };
const parse = (archive: Buffer): Exported => JSON.parse(gunzipSync(archive).toString("utf8")) as Exported;

describe("Export und Import der Benachrichtigungsziele", () => {
  it("Export enthält nur secret:-Verweise; Round-Trip ohne Geheimnisse schaltet Ziele aus und meldet das; Markierung internal wird zurückgesetzt", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/n1.git" });
    expect((await h.api("PUT", `/api/secrets/${p.id}/slack`, { value: WEBHOOK_VALUE })).status).toBe(200);
    expect((await h.api("PUT", `/api/secrets/${p.id}/ntfy-token`, { value: TOKEN_VALUE })).status).toBe(200);
    const store = h.quine.notificationStore;
    await store.put(p.id, { id: "slack", name: "Slack", kind: "webhook", url: "secret:slack", events: ["merged"] });
    await store.put(p.id, { id: "ntfy", name: "ntfy", kind: "ntfy", topic: "quine-alerts", token: "secret:ntfy-token", events: ["run-failed"] });
    await store.put(p.id, { id: "mail", name: "Mail", kind: "email", to: ["ops@example.org"], events: ["plan-awaiting"] });

    const archive = await exportAll(h, { projects: [{ id: p.id }] });
    const text = gunzipSync(archive).toString("utf8");
    expect(text).not.toContain(WEBHOOK_VALUE);
    expect(text).not.toContain(TOKEN_VALUE);
    const targets = parse(archive).projects[0]?.notificationTargets ?? [];
    expect(targets.map((t) => t["id"]).sort()).toEqual(["mail", "ntfy", "slack"]);
    expect(targets.find((t) => t["id"] === "slack")?.["url"]).toBe("secret:slack");
    expect(targets.find((t) => t["id"] === "ntfy")?.["token"]).toBe("secret:ntfy-token");

    const target = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const up = await upload(target, archive);
    expect(up.status).toBe(200);
    const done = await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" } });
    expect(done.status).toBe(200);
    const imported = (await target.quine.storage.projects.list())[0];
    const list = await target.quine.notificationStore.list(imported?.id ?? "");
    expect(list.map((t) => [t.id, t.enabled]).sort()).toEqual([["mail", true], ["ntfy", false], ["slack", false]]);
    expect(done.json.warnings.filter((w) => w.includes("Geheimnis fehlt")).length).toBe(2);
    expect(JSON.stringify(done.json)).not.toContain(WEBHOOK_VALUE);
  });

  it("Import setzt die Admin-Markierung zurück, überspringt ungültige Ziele (Klartext-URL, Klartext-Token) und meldet sie", async () => {
    const h = await setup();
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/n2.git" });
    const file = parse(await exportAll(h, { projects: [{ id: p.id }] })) as unknown as { projects: Record<string, unknown>[] };
    file.projects[0]!["notificationTargets"] = [
      { id: "ok", name: "OK", kind: "email", to: ["ops@example.org"], events: ["merged"] },
      { id: "intern", name: "Intern", kind: "ntfy", url: "http://127.0.0.1:8080", topic: "x", internal: true, events: [] },
      { id: "klartext", name: "K", kind: "webhook", url: "https://hooks.slack.com/services/A/B/C", events: [] },
      { id: "token", name: "T", kind: "ntfy", topic: "x", token: "ghp_abcdefghijklmnopqrstuvwx", events: [] },
      { id: "kaputt", kind: "irgendwas" },
    ];
    const target = await setup();
    const up = await upload(target, gzipSync(JSON.stringify(file)));
    expect(up.status).toBe(200);
    const done = await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" } });
    expect(done.status).toBe(200);
    expect(done.json.skipped.filter((s) => s.kind === "notification-target").map((s) => s.id).sort()).toEqual(["intern", "kaputt", "klartext", "token"]);
    const imported = (await target.quine.storage.projects.list())[0];
    const list = await target.quine.notificationStore.list(imported?.id ?? "");
    expect(list.map((t) => t.id)).toEqual(["ok"]);
    expect(list.every((t) => !t.internal)).toBe(true);
    expect(JSON.stringify(done.json)).not.toContain("ghp_abc");
  });

  it("Vorlagen (global) werden exportiert und importiert; bestehende Vorlagen bleiben", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/n3.git" });
    await h.quine.notificationStore.putTemplate({ id: "vorlage", name: "Vorlage", kind: "email", to: ["ops@example.org"], events: ["merged"] });
    const archive = await exportAll(h, { projects: [{ id: p.id }], global: true });
    expect(parse(archive).global?.notificationTemplates?.map((t) => t.id)).toEqual(["vorlage"]);

    const target = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    await target.quine.notificationStore.putTemplate({ id: "vorlage", name: "Eigene", kind: "email", to: ["x@example.org"], events: [] });
    const up = await upload(target, archive);
    const done = await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" }, global: true });
    expect(done.status).toBe(200);
    const templates = await target.quine.notificationStore.templates();
    expect(templates).toHaveLength(1);
    expect(templates[0]?.name).toBe("Eigene");
    expect(done.json.skipped.some((s) => s.kind === "notification-target" && s.id === "vorlage")).toBe(true);
  });

  it("Klartext-Zugangsdaten in einer von Hand veränderten Zielliste landen nicht im Export", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/n4.git" });
    await h.api("PUT", `/api/secrets/${p.id}/slack`, { value: WEBHOOK_VALUE });
    // am Store vorbei in die Datei geschrieben (der Store selbst lehnt Klartext ab)
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    mkdirSync(join(h.dataDir, "projects", p.id), { recursive: true });
    writeFileSync(join(h.dataDir, "projects", p.id, "notifications.json"), JSON.stringify({ version: 1, targets: [{ id: "x", name: "Slack", kind: "ntfy", topic: "t", url: "https://ntfy.example.org/" + TOKEN_VALUE, events: [], enabled: true, internal: false }] }));
    const { createApp } = await import("../src/app.js");
    const res = await createApp(h.quine).request("/api/export", { method: "POST", headers: { authorization: `Bearer ${h.quine.config.uiToken}`, "content-type": "application/json" }, body: JSON.stringify({ projects: [{ id: p.id }] }) });
    expect(res.status).toBeLessThan(500);
    const body = Buffer.from(await res.arrayBuffer()).toString("latin1");
    expect(body).not.toContain(TOKEN_VALUE);
  });
});
