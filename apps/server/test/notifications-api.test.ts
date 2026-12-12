import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { roleSetup } from "./roles-helpers.js";
import { setup, tempDir } from "./helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const KEY = "ab".repeat(32);
const HOOK_SECRET = "SEHR-GEHEIMER-WEBHOOK-WERT";
type Err = { error: { code: string; message: string; details?: { problems?: string[] } } };
const servers: Server[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

async function receiver(status = 200): Promise<{ url: string; bodies: string[] }> {
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let b = "";
    req.on("data", (d: Buffer) => (b += d.toString()));
    req.on("end", () => {
      bodies.push(b);
      res.writeHead(status).end(`Antwort mit ${HOOK_SECRET}`);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook/${HOOK_SECRET}`, bodies };
}
const target = (over: Record<string, unknown> = {}) => ({ name: "Chat", kind: "webhook", url: "secret:chat", events: ["run-failed", "merged"], internal: true, ...over });

describe("/api: Benachrichtigungen", () => {
  it("anlegen, lesen ohne Werte, Testknopf, Löschen; ein verwendetes Geheimnis lässt sich nicht löschen", async () => {
    const dataDir = tempDir();
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY }, config: { dataDir } });
    const p = await h.project();
    const rx = await receiver();
    const missing = await h.api<Err>("PUT", `/api/projects/${p.id}/notifications/chat`, target());
    expect(missing.status).toBe(400);
    expect(missing.json.error.details?.problems?.join()).toMatch(/unbekanntes Geheimnis chat/);
    expect((await h.api("PUT", `/api/secrets/${p.id}/chat`, { value: rx.url })).status).toBe(200);
    const plain = await h.api<Err>("PUT", `/api/projects/${p.id}/notifications/chat`, target({ url: rx.url }));
    expect(plain.status).toBe(400);
    expect(JSON.stringify(plain.json)).not.toContain(HOOK_SECRET);
    expect((await h.api("PUT", `/api/projects/${p.id}/notifications/chat`, target())).status).toBe(200);

    const list = await h.api<{ targets: unknown[]; events: string[]; emailConfigured: boolean }>("GET", `/api/projects/${p.id}/notifications`);
    expect(list.json.targets).toHaveLength(1);
    expect(list.json.emailConfigured).toBe(false);
    expect(list.json.events).toContain("worker-offline");
    expect(JSON.stringify(list.json)).not.toContain(HOOK_SECRET);

    const test = await h.api<{ ok: boolean; code: string }>("POST", `/api/projects/${p.id}/notifications/chat/test`);
    expect(test.status).toBe(200);
    expect(test.json).toEqual({ ok: true, code: "ok" });
    expect(rx.bodies).toHaveLength(1);
    expect(rx.bodies[0]).toContain("Test");
    expect(JSON.stringify(test.json)).not.toContain(HOOK_SECRET);
    expect((await h.api("POST", `/api/projects/${p.id}/notifications/gibt-es-nicht/test`)).status).toBe(404);

    expect((await h.api("DELETE", `/api/secrets/${p.id}/chat`)).status).toBe(409);
    expect((await h.api("DELETE", `/api/projects/${p.id}/notifications/chat`)).status).toBe(204);
    expect((await h.api("DELETE", `/api/projects/${p.id}/notifications/chat`)).status).toBe(404);
    expect((await h.api("DELETE", `/api/secrets/${p.id}/chat`)).status).toBe(204);
  });

  it("Testknopf bei Fehler der Gegenseite: Code, nie der Antworttext; private Ziele ohne Markierung blockiert", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    const rx = await receiver(403);
    await h.api("PUT", `/api/secrets/${p.id}/chat`, { value: rx.url });
    await h.api("PUT", `/api/projects/${p.id}/notifications/chat`, target());
    const bad = await h.api<{ ok: boolean; code: string }>("POST", `/api/projects/${p.id}/notifications/chat/test`);
    expect(bad.json).toEqual({ ok: false, code: "http_403" });
    await h.api("PUT", `/api/projects/${p.id}/notifications/chat`, target({ internal: false }));
    const blocked = await h.api<{ ok: boolean; code: string }>("POST", `/api/projects/${p.id}/notifications/chat/test`);
    expect(blocked.json).toEqual({ ok: false, code: "blocked" });
    expect(rx.bodies).toHaveLength(1);
  });

  it("E-Mail ohne SMTP: Testknopf meldet „unconfigured“", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    expect((await h.api("PUT", `/api/projects/${p.id}/notifications/mail`, { name: "Mail", kind: "email", to: ["ops@example.org"], events: ["merged"] })).status).toBe(200);
    expect((await h.api<{ code: string }>("POST", `/api/projects/${p.id}/notifications/mail/test`)).json.code).toBe("unconfigured");
  });

  it("Vorlagen: global anlegen, ins Projekt übernehmen; fehlendes Geheimnis schaltet das Ziel aus", async () => {
    const h = await setup({ env: { QUINE_SECRETS_KEY: KEY } });
    const p = await h.project();
    await h.api("PUT", "/api/secrets/global/chat", { value: "https://hooks.example.org/x" });
    expect((await h.api("PUT", "/api/notification-templates/chat", target({ internal: false }))).status).toBe(200);
    expect((await h.api<{ templates: unknown[] }>("GET", "/api/notification-templates")).json.templates).toHaveLength(1);
    const adopted = await h.api<{ target: { enabled: boolean }; missingSecrets: string[] }>("POST", `/api/projects/${p.id}/notifications/from-template`, { templateId: "chat" });
    expect(adopted.status).toBe(201);
    expect(adopted.json).toMatchObject({ target: { enabled: false }, missingSecrets: ["chat"] });
    expect((await h.api("POST", `/api/projects/${p.id}/notifications/from-template`, { templateId: "nein" })).status).toBe(404);
    expect((await h.api("DELETE", "/api/notification-templates/chat")).status).toBe(204);
  });
});

describe("/api: Benachrichtigungen, Rollen", () => {
  it("viewer sieht, maintainer ändert und testet, „intern“ und Vorlagen nur admin", async () => {
    const r = await roleSetup({ env: { QUINE_SECRETS_KEY: KEY, QUINE_BOOTSTRAP_ADMIN: "ada" } });
    const p = await r.h.project();
    const base = `/api/projects/${p.id}/notifications`;
    expect((await r.as.admin("PUT", `/api/secrets/${p.id}/chat`, { value: "https://hooks.example.org/x" })).status).toBe(200);
    expect((await r.as.viewer("GET", base)).status).toBe(200);
    for (const role of ["viewer", "member"] as const) {
      expect((await r.as[role]("PUT", `${base}/chat`, target({ internal: false }))).status, role).toBe(403);
      expect((await r.as[role]("POST", `${base}/chat/test`)).status, role).toBe(403);
      expect((await r.as[role]("DELETE", `${base}/chat`)).status, role).toBe(403);
    }
    expect((await r.as.maintainer("PUT", `${base}/chat`, target({ internal: true }))).status).toBe(403);
    expect((await r.as.maintainer("PUT", `${base}/chat`, target({ internal: false }))).status).toBe(200);
    expect((await r.as.maintainer("POST", `${base}/chat/test`)).status).toBe(200);
    expect((await r.as.maintainer("PUT", `${base}/chat`, target({ internal: true }))).status).toBe(403);
    expect((await r.as.admin("PUT", `${base}/chat`, target({ internal: true }))).status).toBe(200);
    // Vorlagen
    for (const role of ["viewer", "member", "maintainer"] as const) {
      expect((await r.as[role]("GET", "/api/notification-templates")).status, role).toBe(403);
      expect((await r.as[role]("PUT", "/api/notification-templates/x", target())).status, role).toBe(403);
    }
    expect((await r.as.admin("GET", "/api/notification-templates")).status).toBe(200);
    expect((await r.as.maintainer("DELETE", `${base}/chat`)).status).toBe(204);
  });
});
