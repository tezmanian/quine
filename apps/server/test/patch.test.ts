import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { PatchStore } from "../src/patch-store.js";
import { silentLogger } from "../src/log.js";
import { TOKEN, setup, tempDir, type Harness } from "./helpers.js";

type ErrorReply = { error: { code: string; message: string } };
type Claimed = NonNullable<Awaited<ReturnType<Harness["claim"]>>>;

const DIFF = Buffer.concat([Buffer.from("diff --git a/a.txt b/a.txt\n+Grüße\n"), Buffer.from([0, 1, 2, 255, 254])]);

/** Ein build-Job, bereit zum Scheitern. */
async function building(config: Record<string, unknown> = {}): Promise<{ h: Harness; claim: Claimed; runId: string; taskId: string }> {
  const h = await setup({ config: { lockMs: 60_000, ...config } });
  const p = await h.project();
  const t = await h.task(p.id);
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein build-Job");
  return { h, claim, runId: claim.run.id, taskId: t.id };
}

/** Rohe Aufrufe an die HTTP-App (die Antworten sind Binärdaten). */
const rawApp = (h: Harness) => createApp(h.quine);
const upload = (h: Harness, jobId: string, body: BodyInit | null, headers: Record<string, string> = {}) =>
  rawApp(h).request(`/worker/jobs/${jobId}/patch`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/octet-stream", ...headers }, body });
const tokenOf = (claim: Claimed): string => claim.job.lockToken ?? "";

describe("POST /worker/jobs/:id/patch", () => {
  it("speichert den Patch Byte-genau und atomar (keine .tmp-Reste); der Lauf meldet bytes und createdAt", { timeout: 30_000 }, async () => {
    const { h, claim, runId } = await building();
    const res = await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ bytes: DIFF.length });
    const dir = join(h.dataDir, "runs", runId);
    expect(readdirSync(dir)).toEqual(["changes.patch"]);
    const get = await rawApp(h).request(`/api/runs/${runId}/patch`);
    expect(Buffer.from(await get.arrayBuffer()).equals(DIFF)).toBe(true);
    const run = await h.api<{ patch: { bytes: number; createdAt: string } | null }>("GET", `/api/runs/${runId}`);
    expect(run.json.patch?.bytes).toBe(DIFF.length);
    expect(Number.isNaN(Date.parse(run.json.patch?.createdAt ?? ""))).toBe(false);
  });

  it("ohne Bearer: 401; ohne Sperr-Token: 400; falscher Token: 409 und nichts gespeichert", async () => {
    const { h, claim, runId } = await building();
    expect((await rawApp(h).request(`/worker/jobs/${claim.job.id}/patch`, { method: "POST", body: DIFF })).status).toBe(401);
    expect((await upload(h, claim.job.id, DIFF)).status).toBe(400);
    const wrong = await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": "geraten" });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as ErrorReply).error.code).toBe("lock_lost");
    expect(existsSync(join(h.dataDir, "runs", runId, "changes.patch"))).toBe(false);
  });

  it("unbekannter Job: 404; leerer Body: 400; zu groß: 413 (Content-Length und beim Lesen)", async () => {
    const { h, claim, runId } = await building({ patchMaxBytes: 1000 });
    const headers = { "x-quine-lock-token": tokenOf(claim) };
    expect((await upload(h, "gibt-es-nicht", DIFF, headers)).status).toBe(404);
    expect((await upload(h, claim.job.id, new Uint8Array(), headers)).status).toBe(400);
    expect((await upload(h, claim.job.id, Buffer.alloc(1001, 97), headers)).status).toBe(413);
    // ohne Content-Length (Strom): wird beim Lesen erkannt
    const stream = new ReadableStream<Uint8Array>({ start: (c) => { c.enqueue(new Uint8Array(600)); c.enqueue(new Uint8Array(600)); c.close(); } });
    const streamed = await rawApp(h).request(`/worker/jobs/${claim.job.id}/patch`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "x-quine-lock-token": tokenOf(claim) },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(streamed.status).toBe(413);
    expect((await upload(h, claim.job.id, Buffer.alloc(1000, 97), headers)).status).toBe(200); // genau die Grenze
    expect(existsSync(join(h.dataDir, "runs", runId, "changes.patch"))).toBe(true);
  });

  it("plan-Jobs nehmen keinen Patch an (400)", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    expect(claim?.job.kind).toBe("plan");
    const res = await upload(h, claim?.job.id ?? "", DIFF, { "x-quine-lock-token": claim?.job.lockToken ?? "" });
    expect(res.status).toBe(400);
  });

  it("abgebrochene Aufgabe: der Job ist geschlossen, der Upload bekommt 409", async () => {
    const { h, claim, taskId } = await building();
    await h.api("POST", `/api/tasks/${taskId}/cancel`, {});
    expect((await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) })).status).toBe(409);
  });

  it("ein zweiter Upload für denselben Lauf überschreibt (letzter Stand gilt)", async () => {
    const { h, claim, runId } = await building();
    const headers = { "x-quine-lock-token": tokenOf(claim) };
    await upload(h, claim.job.id, Buffer.from("erster"), headers);
    await upload(h, claim.job.id, Buffer.from("zweiter Stand"), headers);
    const get = await rawApp(h).request(`/api/runs/${runId}/patch`);
    expect(await get.text()).toBe("zweiter Stand");
    expect(readdirSync(join(h.dataDir, "runs", runId))).toEqual(["changes.patch"]);
  });

  it("nach fail bleibt der Patch; der Lauf ist failed und meldet den Patch", async () => {
    const { h, claim, runId } = await building({ maxAttempts: 1 });
    await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) });
    const failed = await h.worker(`/jobs/${claim.job.id}/fail`, { lockToken: tokenOf(claim), error: "kaputt" });
    expect(failed.status).toBe(200);
    const run = await h.api<{ status: string; patch: { bytes: number } | null }>("GET", `/api/runs/${runId}`);
    expect(run.json.status).toBe("failed");
    expect(run.json.patch?.bytes).toBe(DIFF.length);
  });
});

describe("GET und DELETE /api/runs/:id/patch", () => {
  it("Download mit Dateiname quine-<taskId>-<runId>.patch, octet-stream, nosniff", async () => {
    const { h, claim, runId, taskId } = await building();
    await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) });
    const res = await rawApp(h).request(`/api/runs/${runId}/patch`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="quine-${taskId}-${runId}.patch"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-length")).toBe(String(DIFF.length));
  });

  it("404 ohne Patch und bei unbekanntem Lauf; patch: null im Lauf", async () => {
    const { h, runId } = await building();
    expect((await h.api<ErrorReply>("GET", `/api/runs/${runId}/patch`)).status).toBe(404);
    expect((await h.api<ErrorReply>("GET", "/api/runs/gibt-es-nicht/patch")).status).toBe(404);
    expect((await h.api<{ patch: null }>("GET", `/api/runs/${runId}`)).json.patch).toBeNull();
  });

  it("DELETE löscht und ist idempotent (204); unbekannter Lauf: 404", async () => {
    const { h, claim, runId } = await building();
    await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) });
    expect((await h.api("DELETE", `/api/runs/${runId}/patch`)).status).toBe(204);
    expect((await h.api("DELETE", `/api/runs/${runId}/patch`)).status).toBe(204);
    expect((await h.api("GET", `/api/runs/${runId}/patch`)).status).toBe(404);
    expect(((await h.api<{ patch: null }>("GET", `/api/runs/${runId}`)).json).patch).toBeNull();
    expect((await h.api("DELETE", "/api/runs/gibt-es-nicht/patch")).status).toBe(404);
  });

  it("GET /api/runs (Liste) bleibt unverändert: ohne patch", async () => {
    const { h, claim } = await building();
    await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) });
    const list = await h.api<Record<string, unknown>[]>("GET", "/api/runs");
    expect(list.json.every((r) => !("patch" in r))).toBe(true);
  });

  it("mit UI-Token: ohne Token 401", async () => {
    const h = await setup({ config: { uiToken: "ui-geheim", host: "127.0.0.1" } });
    const res = await h.request("GET", "/api/runs/x/patch");
    expect(res.status).toBe(401);
    expect((await h.request("DELETE", "/api/runs/x/patch")).status).toBe(401);
  });

  it("der Patch überlebt den Neustart des Servers (liegt im Datenordner)", async () => {
    const { h, claim, runId } = await building();
    await upload(h, claim.job.id, DIFF, { "x-quine-lock-token": tokenOf(claim) });
    const store = new PatchStore(h.dataDir, silentLogger);
    expect(await store.info(runId)).toMatchObject({ bytes: DIFF.length });
    await h.quine.close();
    const again = new PatchStore(h.dataDir, silentLogger);
    expect((await again.info(runId))?.bytes).toBe(DIFF.length);
  });
});

describe("PatchStore", () => {
  const store = (max = 100) => new PatchStore(tempDir(), silentLogger, max);

  it("Pfad-Angriffe mit ../ werden abgewiesen und schreiben nichts", async () => {
    const dir = tempDir();
    const s = new PatchStore(dir, silentLogger, 100);
    for (const id of ["../x", "..", "a/b", "a\\b", "", "x".repeat(101), "a b"]) {
      await expect(s.save(id, Buffer.from("x"))).rejects.toMatchObject({ status: 400 });
      expect(await s.info(id)).toBeNull();
      await s.delete(id); // wirft nicht, löscht nichts
    }
    expect(existsSync(join(dir, "x"))).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("zu groß: 413, leer: 400; Lesen und Löschen ohne Datei sind unkritisch", async () => {
    const s = store(10);
    await expect(s.save("r1", Buffer.alloc(11))).rejects.toMatchObject({ status: 413 });
    await expect(s.save("r1", Buffer.alloc(0))).rejects.toMatchObject({ status: 400 });
    expect(await s.info("r1")).toBeNull();
    await s.delete("r1");
  });

  it("gleichzeitige Uploads und Löschen: nie eine halbe Datei, keine .tmp-Reste", async () => {
    const dir = tempDir();
    const s = new PatchStore(dir, silentLogger, 1_000_000);
    const a = Buffer.alloc(200_000, 97);
    const b = Buffer.alloc(300_000, 98);
    await Promise.all([s.save("r", a), s.save("r", b), s.delete("r"), s.save("r", a)]);
    const info = await s.info("r");
    if (info) expect([a.length, b.length]).toContain(info.bytes);
    expect(readdirSync(join(dir, "runs", "r")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

