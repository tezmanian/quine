import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { isPng, validatePreviewFile } from "../src/artifact-store.js";
import { writeZip } from "../src/skill-zip.js";
import { TOKEN, setup, type Harness } from "./helpers.js";
import { roleSetup } from "./roles-helpers.js";

type Claimed = NonNullable<Awaited<ReturnType<Harness["claim"]>>>;
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixel")]);
const MANIFEST = JSON.stringify({ version: 1, status: "ok", baseline: "off", routes: [{ route: "/settings", shots: [] }], notices: [] });
const zipOf = (files: Record<string, Buffer | string>): Buffer => writeZip(Object.entries(files).map(([path, data]) => ({ path, data: Buffer.from(data), deflate: false })));
const GOOD = { "preview/manifest.json": MANIFEST, "preview/after/01-settings-desktop.png": PNG, "report/a.txt": "x" };

async function building(): Promise<{ h: Harness; claim: Claimed; runId: string }> {
  const h = await setup({ config: { lockMs: 60_000 } });
  const p = await h.project();
  const t = await h.task(p.id);
  await h.queued(t.id);
  const claim = await h.claim({ kinds: ["build"] });
  if (!claim) throw new Error("kein build-Job");
  return { h, claim, runId: claim.run.id };
}
const app = (h: Harness) => createApp(h.quine);
const upload = (h: Harness, claim: Claimed, body: Buffer) => app(h).request(`/worker/jobs/${claim.job.id}/artifacts`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/zip", "x-quine-lock-token": claim.job.lockToken ?? "" }, body: body as unknown as BodyInit });

describe("validatePreviewFile", () => {
  it("Pfade außerhalb von preview/ gehen die Prüfung nichts an", () => {
    expect(validatePreviewFile("report/a.html", Buffer.from("<html>"))).toBeNull();
  });
  it("PNG und Manifest gehen, alles andere unter preview/ nicht", () => {
    expect(validatePreviewFile("preview/after/01-a-desktop.png", PNG)).toBeNull();
    expect(validatePreviewFile("preview/before/01-a-narrow.png", PNG)).toBeNull();
    expect(validatePreviewFile("preview/manifest.json", Buffer.from(MANIFEST))).toBeNull();
    for (const [path, data] of [
      ["preview/after/x.svg", Buffer.from("<svg/>")],
      ["preview/after/x.png", Buffer.from("<html>")],
      ["preview/x.png", PNG],
      ["preview/after/sub/x.png", PNG],
      ["preview/index.html", Buffer.from("<html>")],
      ["preview/manifest.json", Buffer.from("[1]")],
      ["preview/manifest.json", Buffer.from("kein json")],
      ["preview/after/x.png", Buffer.concat([PNG, Buffer.alloc(9 * 1024 * 1024)])],
    ] as const) expect(validatePreviewFile(path, data), path).not.toBeNull();
    expect(isPng(Buffer.from("PNG"))).toBe(false);
  });
});

describe("Vorschau im Satz der Artefakte", () => {
  it("speichert, liefert Manifest und Bild (nur PNG, nosniff, CSP sandbox, no-store)", async () => {
    const { h, claim, runId } = await building();
    expect((await upload(h, claim, zipOf(GOOD))).status).toBe(200);
    const list = await app(h).request(`/api/runs/${runId}/preview`);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { manifest: { status: string }; files: { path: string; bytes: number }[] };
    expect(body.manifest.status).toBe("ok");
    expect(body.files).toEqual([{ path: "preview/after/01-settings-desktop.png", bytes: PNG.length }]);
    const img = await app(h).request(`/api/runs/${runId}/preview/image?path=${encodeURIComponent("preview/after/01-settings-desktop.png")}`);
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/png");
    expect(img.headers.get("x-content-type-options")).toBe("nosniff");
    expect(img.headers.get("content-security-policy")).toBe("sandbox");
    expect(img.headers.get("cache-control")).toBe("no-store");
    expect(Buffer.from(await img.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("Pfadgrenzen: nur preview/…png; Bericht, Manifest, .., absolute Pfade werden abgelehnt", async () => {
    const { h, claim, runId } = await building();
    await upload(h, claim, zipOf(GOOD));
    for (const path of ["report/a.txt", "preview/manifest.json", "../x.png", "/etc/passwd", "preview/after/../../report/a.txt", "preview/after/nope.png.txt"]) {
      const res = await app(h).request(`/api/runs/${runId}/preview/image?path=${encodeURIComponent(path)}`);
      expect(res.status, path).toBe(400);
    }
    expect((await app(h).request(`/api/runs/${runId}/preview/image?path=${encodeURIComponent("preview/after/99-x-desktop.png")}`)).status).toBe(404);
    expect((await app(h).request(`/api/runs/${runId}/preview/image`)).status).toBe(400);
  });

  it("Upload mit falschem Inhalt unter preview/ wird ganz abgelehnt; nichts gespeichert", async () => {
    const { h, claim, runId } = await building();
    for (const bad of [{ "preview/after/a.png": "kein png" } as Record<string, string>, { "preview/evil.html": "<script>1</script>" }, { "preview/after/a.svg": "<svg/>" }] as Record<string, string>[]) {
      const res = await upload(h, claim, zipOf({ ...GOOD, ...bad }));
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("invalid_preview_file");
    }
    expect((await app(h).request(`/api/runs/${runId}/preview`)).status).toBe(404);
  });

  it("ohne Vorschau: 404; Manifest fehlt: keine Vorschau", async () => {
    const { h, claim, runId } = await building();
    expect((await app(h).request(`/api/runs/${runId}/preview`)).status).toBe(404);
    await upload(h, claim, zipOf({ "preview/after/01-a-desktop.png": PNG }));
    expect((await app(h).request(`/api/runs/${runId}/preview`)).status).toBe(404);
  });

  it("Aufbewahrung zählt über die Artefakte: Löschen entfernt die Vorschau", async () => {
    const { h, claim, runId } = await building();
    await upload(h, claim, zipOf(GOOD));
    await h.quine.artifacts.delete(runId);
    expect((await app(h).request(`/api/runs/${runId}/preview`)).status).toBe(404);
  });

  it("viewer darf lesen, ohne Zugang (none) nicht", async () => {
    const r = await roleSetup({ config: { lockMs: 60_000 } });
    const p = await r.h.project();
    const t = await r.h.task(p.id);
    await r.h.queued(t.id);
    const claim = await r.h.claim({ kinds: ["build"] });
    if (!claim) throw new Error("kein build-Job");
    const runId = claim.run.id;
    expect((await upload(r.h, claim, zipOf(GOOD))).status).toBe(200);
    const as = (role: "viewer" | "member" | "admin", path: string) => app(r.h).request(path, { headers: { authorization: `Bearer ${r.h.quine.config.uiToken}`, "x-quine-session": r.sessions[role] } });
    for (const path of [`/api/runs/${runId}/preview`, `/api/runs/${runId}/preview/image?path=${encodeURIComponent("preview/after/01-settings-desktop.png")}`]) expect((await as("viewer", path)).status, path).toBe(200);
    expect((await r.as.admin("PUT", `/api/projects/${p.id}/members/${r.ids.member}`, { role: "none" })).status).toBe(200);
    expect((await as("member", `/api/runs/${runId}/preview`)).status).toBe(404);
  });
});
