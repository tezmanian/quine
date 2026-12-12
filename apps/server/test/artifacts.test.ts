import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { readZip, writeZip } from "../src/skill-zip.js";
import { TOKEN, setup, type Harness } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

type ErrorReply = { error: { code: string; message: string } };
type Claimed = NonNullable<Awaited<ReturnType<Harness["claim"]>>>;

const zipOf = (files: Record<string, string>, deflate = true): Buffer => writeZip(Object.entries(files).map(([path, data]) => ({ path, data: Buffer.from(data), deflate })));
const FILES = { "report/index.html": "<script>alert(1)</script>", "shots/a.svg": "<svg onload=alert(1)/>", "coverage/lcov.info": "TN:\nSF:a.ts\n" };

async function building(config: Record<string, unknown> = {}): Promise<{ h: Harness; claim: Claimed; runId: string; taskId: string }> {
  const h = await setup({ config: { lockMs: 60_000, ...config } });
  const p = await h.project();
  const t = await h.task(p.id);
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein build-Job");
  return { h, claim, runId: claim.run.id, taskId: t.id };
}
const app = (h: Harness) => createApp(h.quine);
const upload = (h: Harness, jobId: string, body: Uint8Array | null, headers: Record<string, string> = {}) =>
  app(h).request(`/worker/jobs/${jobId}/artifacts`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/zip", ...headers }, body: body as BodyInit | null });
const tokenOf = (claim: Claimed): string => claim.job.lockToken ?? "";
const get = (h: Harness, path: string) => app(h).request(path);

describe("POST /worker/jobs/:id/artifacts", () => {
  it("speichert, der Lauf meldet Anzahl und Summe, keine .tmp-Reste", async () => {
    const { h, claim, runId } = await building();
    const res = await upload(h, claim.job.id, zipOf(FILES), { "x-quine-lock-token": tokenOf(claim) });
    expect(res.status).toBe(200);
    const total = Object.values(FILES).reduce((n, v) => n + Buffer.byteLength(v), 0);
    expect(await res.json()).toEqual({ files: 3, bytes: total });
    expect(readdirSync(join(h.dataDir, "runs", runId))).toEqual(["artifacts"]);
    const run = await h.api<{ artifacts: { files: number; bytes: number } | null; artifactsDeleted?: boolean }>("GET", `/api/runs/${runId}`);
    expect(run.json.artifacts).toEqual({ files: 3, bytes: total });
    expect(run.json.artifactsDeleted).toBeUndefined();
  });

  it("ohne Bearer: 401; ohne Sperr-Token: 400; falscher Token: 409; unbekannter Job: 404; nichts gespeichert", async () => {
    const { h, claim, runId } = await building();
    expect((await app(h).request(`/worker/jobs/${claim.job.id}/artifacts`, { method: "POST", body: zipOf(FILES) as unknown as BodyInit })).status).toBe(401);
    expect((await upload(h, claim.job.id, zipOf(FILES))).status).toBe(400);
    const wrong = await upload(h, claim.job.id, zipOf(FILES), { "x-quine-lock-token": "geraten" });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as ErrorReply).error.code).toBe("lock_lost");
    expect((await upload(h, "gibt-es-nicht", zipOf(FILES), { "x-quine-lock-token": tokenOf(claim) })).status).toBe(404);
    expect(existsSync(join(h.dataDir, "runs", runId, "artifacts"))).toBe(false);
  });

  it("plan-Jobs nehmen keine Artefakte an (400)", async () => {
    const h = await setup();
    const p = await h.project();
    await h.task(p.id);
    const claim = await h.claim({ kinds: ["plan"] });
    const res = await upload(h, claim?.job.id ?? "", zipOf(FILES), { "x-quine-lock-token": claim?.job.lockToken ?? "" });
    expect(res.status).toBe(400);
  });

  it("ungültiger Pfad im ZIP: 400 invalid_artifact_path; zu groß: 413 artifacts_too_large", async () => {
    const { h, claim, runId } = await building({ artifactMaxBytes: 1000 });
    const headers = { "x-quine-lock-token": tokenOf(claim) };
    const bad = await upload(h, claim.job.id, zipOf({ "../escape.txt": "x" }), headers);
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as ErrorReply).error.code).toBe("invalid_artifact_path");
    const big = await upload(h, claim.job.id, zipOf({ "a.bin": "x".repeat(1001) }, false), headers);
    expect(big.status).toBe(413);
    expect(((await big.json()) as ErrorReply).error.code).toBe("artifacts_too_large");
    const bomb = await upload(h, claim.job.id, writeZip([{ path: "z.bin", data: Buffer.alloc(200_000), deflate: true }]), headers);
    expect(bomb.status).toBe(413);
    // Body größer als jede erlaubte Größe: schon an Content-Length erkannt
    expect((await upload(h, claim.job.id, Buffer.alloc(app(h) && h.quine.artifacts.maxUploadBytes + 1), headers)).status).toBe(413);
    expect(existsSync(join(h.dataDir, "runs", runId, "artifacts"))).toBe(false);
  });

  it("abgebrochene Aufgabe: 409; ein zweiter Upload ersetzt den ersten", async () => {
    const { h, claim, runId, taskId } = await building();
    const headers = { "x-quine-lock-token": tokenOf(claim) };
    await upload(h, claim.job.id, zipOf({ "a.txt": "eins" }), headers);
    await upload(h, claim.job.id, zipOf({ "b.txt": "zwei" }), headers);
    const list = await get(h, `/api/runs/${runId}/artifacts`);
    expect(((await list.json()) as { files: { path: string }[] }).files.map((f) => f.path)).toEqual(["b.txt"]);
    await h.api("POST", `/api/tasks/${taskId}/cancel`, {});
    expect((await upload(h, claim.job.id, zipOf({ "c.txt": "x" }), headers)).status).toBe(409);
  });
});

describe("Lese-API der Artefakte", () => {
  async function stored() {
    const ctx = await building();
    await upload(ctx.h, ctx.claim.job.id, zipOf(FILES), { "x-quine-lock-token": tokenOf(ctx.claim) });
    return ctx;
  }

  it("Liste: Dateien, Summe, Zeitpunkt; 404 für unbekannten Lauf und Lauf ohne Artefakte", async () => {
    const { h, runId } = await stored();
    const res = await get(h, `/api/runs/${runId}/artifacts`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { files: { path: string; bytes: number }[]; totalBytes: number; createdAt: string };
    expect(body.files.map((f) => f.path)).toEqual(["coverage/lcov.info", "report/index.html", "shots/a.svg"]);
    expect(body.totalBytes).toBe(body.files.reduce((n, f) => n + f.bytes, 0));
    expect(Number.isNaN(Date.parse(body.createdAt))).toBe(false);
    expect((await get(h, "/api/runs/gibt-es-nicht/artifacts")).status).toBe(404);
    const empty = await building();
    expect((await get(empty.h, `/api/runs/${empty.runId}/artifacts`)).status).toBe(404);
    expect((await get(empty.h, `/api/runs/${empty.runId}/artifacts.zip`)).status).toBe(404);
  });

  it.each(["report/index.html", "shots/a.svg", "coverage/lcov.info"])("Einzel-Download %s: immer attachment, octet-stream, nosniff, sandbox-CSP, no-store", async (path) => {
    const { h, runId } = await stored();
    const res = await get(h, `/api/runs/${runId}/artifacts/file?path=${encodeURIComponent(path)}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/octet-stream");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="[A-Za-z0-9._-]+"/);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe(FILES[path as keyof typeof FILES]);
  });

  it("Pfade außerhalb und unbekannte Dateien werden abgewiesen", async () => {
    const { h, runId } = await stored();
    const q = (p: string) => get(h, `/api/runs/${runId}/artifacts/file?path=${encodeURIComponent(p)}`);
    for (const bad of ["../../x", "../artifacts/report/index.html", "/etc/passwd", "report\\index.html", "a:b", "report//index.html"]) {
      const res = await q(bad);
      expect(res.status, bad).toBe(400);
      expect(((await res.json()) as ErrorReply).error.code).toBe("invalid_artifact_path");
    }
    expect((await get(h, `/api/runs/${runId}/artifacts/file`)).status).toBe(400);
    expect((await q("gibt/es/nicht.txt")).status).toBe(404);
    expect((await q("report")).status).toBe(404); // Ordner
    expect((await get(h, `/api/runs/gibt-es-nicht/artifacts/file?path=a`)).status).toBe(404);
  });

  it("ZIP: Inhalt stimmt, Dateiname, gleiche Schutz-Header", async () => {
    const { h, runId, taskId } = await stored();
    const res = await get(h, `/api/runs/${runId}/artifacts.zip`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="quine-${taskId}-${runId}-artifacts.zip"`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toBe("sandbox");
    const entries = readZip(Buffer.from(await res.arrayBuffer()), { maxEntries: 10, maxTotalBytes: 10_000 });
    expect(Object.fromEntries(entries.map((e) => [e.path, e.data.toString()]))).toEqual(FILES);
  });

  it("DELETE löscht (idempotent); danach 404 und artifacts null", async () => {
    const { h, runId } = await stored();
    expect((await h.api("DELETE", `/api/runs/${runId}/artifacts`)).status).toBe(204);
    expect((await h.api("DELETE", `/api/runs/${runId}/artifacts`)).status).toBe(204);
    expect((await get(h, `/api/runs/${runId}/artifacts`)).status).toBe(404);
    expect((await h.api<{ artifacts?: unknown }>("GET", `/api/runs/${runId}`)).json.artifacts).toBeUndefined();
  });
});

describe("Sichtbarkeit je Projektrolle", () => {
  it("viewer darf lesen, nicht löschen; ohne Zugang (none) 404; Löschen nur für Admins", async () => {
    const r = await roleSetup({ config: { lockMs: 60_000 } });
    const p = await r.h.project();
    const t = await r.h.task(p.id);
    await r.h.queued(t.id);
    const claim = await r.h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein build-Job");
    const runId = claim.run.id;
    // Downloads sind keine JSON-Antworten: roh mit dem Sitzungstoken
    const as = (role: "viewer" | "member" | "admin", method: string, path: string) => app(r.h).request(path, { method, headers: { authorization: `Bearer ${r.h.quine.config.uiToken}`, "x-quine-session": r.sessions[role] } });
    expect((await upload(r.h, claim.job.id, zipOf({ "a.txt": "x" }), { "x-quine-lock-token": claim.job.lockToken ?? "" })).status).toBe(200);
    for (const path of [`/api/runs/${runId}/artifacts`, `/api/runs/${runId}/artifacts/file?path=a.txt`, `/api/runs/${runId}/artifacts.zip`]) {
      expect((await as("viewer", "GET", path)).status, path).toBe(200);
    }
    expect((await as("viewer", "DELETE", `/api/runs/${runId}/artifacts`)).status).toBe(403);
    expect((await r.as.admin("PUT", `/api/projects/${p.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    for (const path of [`/api/runs/${runId}/artifacts`, `/api/runs/${runId}/artifacts/file?path=a.txt`, `/api/runs/${runId}/artifacts.zip`]) {
      expect((await as("member", "GET", path)).status, path).toBe(404);
    }
    expect((await as("admin", "DELETE", `/api/runs/${runId}/artifacts`)).status).toBe(204);
  });
});
