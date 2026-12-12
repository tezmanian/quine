import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { setup } from "./helpers.js";
import { exportAll, runImport, upload } from "./import-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const repo = (id: string, over: Record<string, unknown> = {}): Record<string, unknown> => ({ id, repoUrl: `https://example.test/acme/${id}.git`, scmPlugin: "@quine/plugin-scm-fake", ...over });

describe("Export und Import der weiteren Repos", () => {
  it("Export enthält repos, Import legt repos.json an; alte Dateien ohne Feld bleiben gültig", async () => {
    const h = await setup();
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/main-repo.git" });
    await h.api("PUT", `/api/projects/${p.id}/repos`, { repos: [repo("api", { mergeOrder: 1 }), repo("shared")] });
    const archive = await exportAll(h, { projects: [{ id: p.id }] });
    const file = JSON.parse(gunzipSync(archive).toString("utf8")) as { projects: { repos?: { id: string }[] }[] };
    expect(file.projects[0]?.repos?.map((r) => r.id)).toEqual(["api", "shared"]);

    const target = await setup();
    const up = await upload(target, archive);
    expect((await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" } })).status).toBe(200);
    const imported = (await target.quine.storage.projects.list())[0];
    expect((await target.quine.repos.list(imported?.id ?? "")).map((r) => [r.id, r.mergeOrder])).toEqual([["api", 1], ["shared", 0]]);

    // Datei ohne Feld
    const plain = await setup();
    const q = await plain.project({ name: "Ohne", repoUrl: "https://example.test/acme/ohne.git" });
    const old = await exportAll(plain, { projects: [{ id: q.id }] });
    expect(gunzipSync(old).toString("utf8")).not.toContain('"repos"');
    const t2 = await setup();
    const up2 = await upload(t2, old);
    expect((await runImport(t2, (up2.json as { importId: string }).importId, { projects: { [q.id]: "uebernehmen" } })).status).toBe(200);
    expect(await t2.quine.repos.list((await t2.quine.storage.projects.list())[0]?.id ?? "")).toEqual([]);
  });

  it("ungültige Repos werden nicht übernommen und gemeldet", async () => {
    const h = await setup();
    const p = await h.project({ name: "Quelle", repoUrl: "https://example.test/acme/x1.git" });
    const archive = await exportAll(h, { projects: [{ id: p.id }] });
    const file = JSON.parse(gunzipSync(archive).toString("utf8")) as { projects: Record<string, unknown>[] };
    file.projects[0]!["repos"] = [repo("x1"), repo("ok")];
    const target = await setup();
    const up = await upload(target, gzipSync(JSON.stringify(file)));
    const done = await runImport(target, (up.json as { importId: string }).importId, { projects: { [p.id]: "uebernehmen" } });
    expect(done.status).toBe(200);
    expect(done.json.skipped.some((s) => s.kind === "project" && /Weitere Repos/.test(s.reason ?? ""))).toBe(true);
    expect(await target.quine.repos.list((await target.quine.storage.projects.list())[0]?.id ?? "")).toEqual([]);
  });
});
