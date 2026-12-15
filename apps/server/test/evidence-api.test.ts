import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { TOKEN, setup, type Harness } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

type ErrorReply = { error: { code: string; message: string } };
type View = { id: string; projectId: string; kind: string; deleted: boolean; claim: string; ref?: Record<string, unknown> };
type Claimed = NonNullable<Awaited<ReturnType<Harness["claim"]>>>;

const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
const note = (text: string) => ({ claim: "Behauptung", confidence: 0.7, kind: "note", ref: { text } });
const app = (h: Harness) => createApp(h.quine);
const post = (h: Harness, claim: Claimed, path: string, body: BodyInit, headers: Record<string, string> = {}, token: string | null = claim.job.lockToken ?? null) =>
  app(h).request(`/worker/jobs/${claim.job.id}${path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, ...(token === null ? {} : { "x-quine-lock-token": token }), ...headers }, body });
const json = (h: Harness, claim: Claimed, body: unknown, token?: string | null) => post(h, claim, "/evidence", JSON.stringify(body), { "content-type": "application/json" }, token);

async function planning(): Promise<{ h: Harness; claim: Claimed; projectId: string }> {
  const h = await setup({ config: { lockMs: 60_000 } });
  const p = await h.project();
  await h.task(p.id);
  const claim = await h.claim({ kinds: ["plan"] });
  if (!claim) throw new Error("kein plan-Job");
  return { h, claim, projectId: p.id };
}

describe("Web-API der Nachweise", () => {
  it("Notiz anlegen, lesen, listen, löschen (Löschmarker), Audit nennt Art und ID, nie Inhalt", async () => {
    const h = await setup();
    const p = await h.project();
    const created = await h.api<View>("POST", `/api/projects/${p.id}/evidence`, note(`Notiz ${ghToken()}`));
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ kind: "note", projectId: p.id, ref: { text: "Notiz [geschwärzt]" } });
    expect((await h.api<View>("GET", `/api/evidence/${created.json.id}`)).json.id).toBe(created.json.id);
    expect((await h.api<View[]>("GET", `/api/projects/${p.id}/evidence?kind=note&limit=5`)).json).toHaveLength(1);
    expect((await h.api<View[]>("GET", `/api/projects/${p.id}/evidence?kind=test`)).json).toEqual([]);
    expect((await h.api<ErrorReply>("GET", `/api/projects/${p.id}/evidence?kind=video`)).status).toBe(400);
    expect((await h.api("DELETE", `/api/evidence/${created.json.id}`)).status).toBe(204);
    expect((await h.api<View>("GET", `/api/evidence/${created.json.id}`)).json).toMatchObject({ deleted: true, claim: "" });
    const audit = JSON.stringify((await h.api<{ entries: unknown[] }>("GET", "/api/audit?limit=50")).json);
    expect(audit).toContain("evidence.create");
    expect(audit).toContain("evidence.delete");
    expect(audit).toContain(created.json.id);
    expect(audit).not.toContain("Behauptung");
    expect(audit).not.toContain("Notiz");
  });

  it("Web legt nur Notizen an; ungültige Eingaben und unbekannte Projekte/Nachweise", async () => {
    const h = await setup();
    const p = await h.project();
    const run = await h.api<ErrorReply>("POST", `/api/projects/${p.id}/evidence`, { claim: "c", confidence: 1, kind: "run", ref: { runId: "r", phase: "build", excerpt: "x" } });
    expect(run.status).toBe(400);
    expect((await h.api("POST", `/api/projects/${p.id}/evidence`, { ...note("x"), confidence: 2 })).status).toBe(400);
    expect((await h.api("POST", "/api/projects/00000000-0000-7000-8000-000000000009/evidence", note("x"))).status).toBe(404);
    expect((await h.api("GET", "/api/evidence/gibt-es-nicht")).status).toBe(404);
    expect((await h.api("DELETE", "/api/evidence/gibt-es-nicht")).status).toBe(404);
    expect((await h.api("GET", "/api/evidence/gibt-es-nicht/file")).status).toBe(404);
  });

  it("Rollen: viewer liest, member legt an, nur admin löscht; ohne Zugang 404", async () => {
    const r = await roleSetup();
    const p = await r.h.project();
    expect((await r.as.viewer("POST", `/api/projects/${p.id}/evidence`, note("x"))).status).toBe(403);
    const created = await r.as.member<View>("POST", `/api/projects/${p.id}/evidence`, note("x"));
    expect(created.status).toBe(201);
    expect((await r.as.viewer("GET", `/api/projects/${p.id}/evidence`)).status).toBe(200);
    expect((await r.as.viewer("GET", `/api/evidence/${created.json.id}`)).status).toBe(200);
    expect((await r.as.member("DELETE", `/api/evidence/${created.json.id}`)).status).toBe(403);
    expect((await r.as.maintainer("DELETE", `/api/evidence/${created.json.id}`)).status).toBe(403);
    expect((await r.as.admin("PUT", `/api/projects/${p.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    expect((await r.as.member("GET", `/api/evidence/${created.json.id}`)).status).toBe(404);
    expect((await r.as.admin("DELETE", `/api/evidence/${created.json.id}`)).status).toBe(204);
  });
});

describe("Worker-API der Nachweise", () => {
  it("Projekt kommt aus dem Job, nicht aus dem Body; fremde Felder werden abgelehnt", async () => {
    const { h, claim, projectId } = await planning();
    const other = await h.project({ name: "anderes" });
    const ok = await json(h, claim, { claim: "Lauf", confidence: 0.9, kind: "run", ref: { runId: claim.run.id, phase: "plan", excerpt: "x" } });
    expect(ok.status).toBe(201);
    expect(((await ok.json()) as View).projectId).toBe(projectId);
    expect((await json(h, claim, { ...note("x"), projectId: other.id })).status).toBe(400);
    expect((await h.api<View[]>("GET", `/api/projects/${other.id}/evidence`)).json).toEqual([]);
    expect((await h.api<View[]>("GET", `/api/projects/${projectId}/evidence`)).json).toHaveLength(1);
    const audit = JSON.stringify((await h.api("GET", "/api/audit?limit=50")).json);
    expect(audit).toContain("evidence.create");
  });

  it("ohne Bearer 401, ohne Sperr-Token 400, falscher Token 409, unbekannter Job 404; nichts gespeichert", async () => {
    const { h, claim, projectId } = await planning();
    expect((await app(h).request(`/worker/jobs/${claim.job.id}/evidence`, { method: "POST", body: JSON.stringify(note("x")) })).status).toBe(401);
    expect((await post(h, claim, "/evidence", JSON.stringify(note("x")), {}, null)).status).toBe(400);
    const wrong = await json(h, claim, note("x"), "geraten");
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as ErrorReply).error.code).toBe("lock_lost");
    const unknown = await app(h).request("/worker/jobs/gibt-es-nicht/evidence", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-quine-lock-token": "x" }, body: JSON.stringify(note("x")) });
    expect(unknown.status).toBe(404);
    expect((await h.api<View[]>("GET", `/api/projects/${projectId}/evidence`)).json).toEqual([]);
  });

  it("Dateien: Log wird geschwärzt abgelegt, Download nur als attachment mit nosniff, Hash wird geprüft", async () => {
    const { h, claim, projectId } = await planning();
    const tok = ghToken();
    const up = await post(h, claim, "/evidence/files?kind=log&name=build.log", `fehler ${tok}`);
    expect(up.status).toBe(201);
    const file = (await up.json()) as { name: string; sha256: string; bytes: number };
    expect(readdirSync(join(h.dataDir, "evidence", projectId))).toEqual([file.sha256]);
    const created = await json(h, claim, { claim: "Build rot", confidence: 1, kind: "test", ref: { command: "pnpm test", result: "red", summary: "kaputt", file } });
    expect(created.status).toBe(201);
    const id = ((await created.json()) as View).id;
    const dl = await app(h).request(`/api/evidence/${id}/file`);
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toBe('attachment; filename="build.log"');
    expect(dl.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dl.headers.get("content-type")).toBe("application/octet-stream");
    expect(await dl.text()).toBe("fehler [geschwärzt]");
    expect((await h.api("DELETE", `/api/evidence/${id}`)).status).toBe(204);
    expect(existsSync(join(h.dataDir, "evidence", projectId, file.sha256))).toBe(false);
    expect((await app(h).request(`/api/evidence/${id}/file`)).status).toBe(404);
  });

  it("Screenshots nur mit Einstellung (403) und nur PNG (400); Binärdaten als Log werden abgelehnt", async () => {
    const { h, claim, projectId } = await planning();
    expect((await post(h, claim, "/evidence/files?kind=screenshot&name=a.png", PNG)).status).toBe(403);
    expect((await h.api("PATCH", `/api/projects/${projectId}/settings`, { "evidence.screenshots": true })).status).toBe(200);
    expect((await post(h, claim, "/evidence/files?kind=screenshot&name=a.png", "kein png")).status).toBe(400);
    expect((await post(h, claim, "/evidence/files?kind=log&name=a.bin", PNG)).status).toBe(400);
    expect((await post(h, claim, "/evidence/files?kind=video", "x")).status).toBe(400);
    const up = await post(h, claim, "/evidence/files?kind=screenshot&name=a.png", PNG);
    expect(up.status).toBe(201);
    const file = (await up.json()) as { name: string; sha256: string; bytes: number };
    const created = await json(h, claim, { claim: "Seite", confidence: 0.6, kind: "screenshot", ref: { ...file, page: "/board" } });
    expect(created.status).toBe(201);
  });

  it("Dateigröße: zu große Datei 413; falscher Sperr-Token speichert nichts", async () => {
    const { h, claim, projectId } = await planning();
    const big = await post(h, claim, "/evidence/files?kind=log&name=big.log", Buffer.alloc(5 * 1024 * 1024 + 1, "a"));
    expect(big.status).toBe(413);
    expect(((await big.json()) as ErrorReply).error.code).toBe("evidence_too_large");
    expect((await post(h, claim, "/evidence/files?kind=log&name=a.log", "x", {}, "geraten")).status).toBe(409);
    expect(existsSync(join(h.dataDir, "evidence", projectId))).toBe(false);
  });
});

describe("Einstellung evidence.screenshots", () => {
  it("steht mit Standard aus im Register", async () => {
    const h = await setup();
    const p = await h.project();
    const view = await h.api<{ settings: { key: string; default: unknown; section: string }[] }>("GET", `/api/projects/${p.id}/settings`);
    expect(view.json.settings.find((s) => s.key === "evidence.screenshots")).toMatchObject({ default: false, section: "security" });
  });
});
