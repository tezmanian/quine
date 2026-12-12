import { gunzipSync, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { exportFileSchema, type ExportFile } from "../src/transfer/format.js";
import type { SkillFile } from "../src/skill-validate.js";
import { setup, type Harness } from "./helpers.js";
import { exportAll, runImport, upload } from "./import-helpers.js";
import { skillMd } from "./skill-fixtures.js";

vi.setConfig({ testTimeout: 60_000 });

const raw = (buf: Buffer): Record<string, any> => JSON.parse(gunzipSync(buf).toString("utf8")); // eslint-disable-line @typescript-eslint/no-explicit-any -- Testzugriff auf die rohe Datei
const parse = (buf: Buffer): ExportFile => exportFileSchema.parse(raw(buf));
const pack = (file: unknown): Buffer => gzipSync(Buffer.from(JSON.stringify(file)));
const tree = (name: string, body = "Anleitung", extra: Record<string, string> = {}): SkillFile[] => [
  { path: "SKILL.md", data: Buffer.from(skillMd(name, "Beschreibung", body)), mode: 0o644, kind: "file" },
  ...Object.entries(extra).map(([path, data]) => ({ path, data: Buffer.from(data), mode: 0o644, kind: "file" as const })),
];
const add = (h: Harness, files: SkillFile[]) => h.quine.skillStore.add(files, { source: "upload", by: "ada" });
const exportGlobal = (h: Harness) => exportAll(h, { global: true });

async function source() {
  const h = await setup();
  await add(h, tree("alpha", "eins", { "notes.txt": "Notizen" }));
  await add(h, tree("beta"));
  return h;
}

describe("Export und Import der Skill-Sammlung", () => {
  it("Export enthält die aktuellen Stände mit Hash", async () => {
    const h = await source();
    const file = parse(await exportGlobal(h));
    const alpha = file.global?.skills?.find((k) => k.name === "alpha");
    expect(file.global?.skills?.map((k) => k.name)).toEqual(["alpha", "beta"]);
    expect(alpha).toMatchObject({ stand: h.quine.skillStore.ref("alpha")?.stand, hash: h.quine.skillStore.ref("alpha")?.hash, source: "upload" });
    expect(alpha?.files.map((f) => f.path).sort()).toEqual(["SKILL.md", "notes.txt"]);
    expect(Buffer.from(alpha?.files.find((f) => f.path === "notes.txt")?.dataBase64 ?? "", "base64").toString()).toBe("Notizen");
  });

  it("Roundtrip in eine zweite Instanz; ohne Entscheidung wird nichts übernommen", async () => {
    const h = await source();
    const exported = await exportGlobal(h);
    const target = await setup();
    const preview = await upload(target, exported);
    expect(preview.json.skills?.map((k) => [k.name, k.status])).toEqual([["alpha", "new"], ["beta", "new"]]);
    const none = await runImport(target, preview.json.importId, { global: true });
    expect(none.status).toBe(200);
    expect(target.quine.skillStore.has("alpha")).toBe(false);
    const again = await upload(target, exported); // die importId gilt nur einmal
    const res = await runImport(target, again.json.importId, { skills: { alpha: true } });
    expect(res.status).toBe(200);
    expect(res.json.imported.skills).toBe(1);
    expect(target.quine.skillStore.has("alpha")).toBe(true);
    expect(target.quine.skillStore.has("beta")).toBe(false);
    expect(target.quine.skillStore.ref("alpha")).toEqual(h.quine.skillStore.ref("alpha"));
    const files = await target.quine.skillStore.readTree("alpha", h.quine.skillStore.ref("alpha")?.stand ?? "");
    expect(files.map((f) => f.path).sort()).toEqual(["SKILL.md", "notes.txt"]);
    expect((await target.quine.skillStore.get("alpha"))?.source).toBe("import");
  });

  it("gleicher Stand wird übersprungen, abweichender Inhalt wird ein neuer Stand", async () => {
    const h = await source();
    const exported = await exportGlobal(h);
    const target = await setup();
    await add(target, tree("alpha", "eins", { "notes.txt": "Notizen" })); // gleicher Inhalt
    await add(target, tree("beta", "anders")); // abweichend
    const preview = await upload(target, exported);
    expect(preview.json.skills?.map((k) => [k.name, k.status])).toEqual([["alpha", "same"], ["beta", "differs"]]);
    const before = await target.quine.skillStore.get("beta");
    const res = await runImport(target, preview.json.importId, { skills: { alpha: true, beta: true } });
    expect(res.json.imported.skills).toBe(1);
    const after = await target.quine.skillStore.get("beta");
    expect(after?.stands).toHaveLength(2);
    expect(after?.stand).toBe(h.quine.skillStore.ref("beta")?.stand);
    expect(after?.stands.find((s) => s.stand === before?.stand)).toBeDefined(); // der alte Stand bleibt
    expect((await target.quine.skillStore.get("alpha"))?.stands).toHaveLength(1);
  });

  it("manipulierter Hash oder Inhalt → Fehler für diesen Skill, Rest läuft", async () => {
    const h = await source();
    const file = raw(await exportGlobal(h));
    file.global.skills[0].hash = "0".repeat(64);
    file.global.skills[1].files[0].dataBase64 = Buffer.from(skillMd("beta", "x", "manipuliert")).toString("base64");
    file.global.skills.push({ ...structuredClone(raw(await exportGlobal(await (async () => { const o = await setup(); await add(o, tree("gamma")); return o; })())).global.skills[0]) });
    const target = await setup();
    const preview = await upload(target, pack(file));
    expect(preview.json.skills?.map((k) => k.status)).toEqual(["invalid", "invalid", "new"]);
    const res = await runImport(target, preview.json.importId, { skills: { alpha: true, beta: true, gamma: true } });
    expect(res.status).toBe(200);
    expect(res.json.skipped.filter((s) => s.kind === "skill").map((s) => s.id).sort()).toEqual(["alpha", "beta"]);
    expect(target.quine.skillStore.has("gamma")).toBe(true);
    expect(target.quine.skillStore.has("alpha")).toBe(false);
  });

  it.each([
    ["Symlink", (f: any) => { f.files[0].kind = "symlink"; }], // eslint-disable-line @typescript-eslint/no-explicit-any -- Testzugriff auf die rohe Datei
    ["Pfad aus dem Ordner", (f: any) => { f.files.push({ path: "../x", mode: 420, sha256: "", dataBase64: "" }); }], // eslint-disable-line @typescript-eslint/no-explicit-any -- Testzugriff
  ])("Skill mit %s wird abgelehnt", async (_n, mutate) => {
    const h = await source();
    const file = raw(await exportGlobal(h));
    mutate(file.global.skills[0]);
    const target = await setup();
    const preview = await upload(target, pack(file));
    const res = await runImport(target, preview.json.importId, { skills: { alpha: true, beta: true } });
    expect(res.status).toBe(200);
    expect(res.json.skipped.some((s) => s.kind === "skill" && s.id === "alpha")).toBe(true);
    expect(target.quine.skillStore.has("alpha")).toBe(false);
    expect(target.quine.skillStore.has("beta")).toBe(true);
  });

  it("Namensfehler in SKILL.md und Zugangsdaten werden beim Import abgelehnt, auch bei stimmenden Hashes", async () => {
    const o = await setup();
    const { createHash } = await import("node:crypto");
    const { treeHash } = await import("../src/skill-validate.js");
    const make = (name: string, files: SkillFile[]) => ({
      name, stand: treeHash(files).slice(0, 16), source: "upload", hash: treeHash(files),
      files: files.map((f) => ({ path: f.path, mode: 420, sha256: createHash("sha256").update(f.data).digest("hex"), dataBase64: f.data.toString("base64") })),
    });
    const wrongName = make("alpha", tree("anderer-name"));
    const secret = make("beta", tree("beta", "x", { "config.txt": `token ghp_${"a".repeat(36)}` }));
    const file = raw(await exportGlobal(o));
    file.global.skills = [wrongName, secret];
    const target = await setup();
    const preview = await upload(target, pack(file));
    expect(preview.json.skills?.map((k) => k.status)).toEqual(["invalid", "invalid"]);
    const res = await runImport(target, preview.json.importId, { skills: { alpha: true, beta: true } });
    expect(res.json.skipped.filter((s) => s.kind === "skill")).toHaveLength(2);
    expect(target.quine.skillStore.has("alpha") || target.quine.skillStore.has("beta")).toBe(false);
  });

  it("Entscheidung für einen Skill, den es nicht gibt → 422", async () => {
    const h = await source();
    const target = await setup();
    const preview = await upload(target, await exportGlobal(h));
    const res = await runImport(target, preview.json.importId, { skills: { fehlt: true } });
    expect(res.status).toBe(422);
  });

  it("ältere Datei ohne global.skills bleibt importierbar", async () => {
    const h = await source();
    const file = raw(await exportGlobal(h));
    delete file.global.skills;
    const target = await setup();
    const preview = await upload(target, pack(file));
    expect(preview.status).toBe(200);
    expect(preview.json.skills).toBeUndefined();
    const res = await runImport(target, preview.json.importId, { global: true });
    expect(res.status).toBe(200);
    expect(res.json.imported.skills).toBe(0);
  });

  it("Export lässt einen Skill mit Zugangsdaten aus und nennt ihn im Header", async () => {
    const h = await source();
    // Am Prüfer des Uploads vorbei direkt in den Speicher gelegt (z. B. ein älterer Stand vor einer verschärften Prüfung)
    const store = h.quine.skillStore;
    const real = store.readTree.bind(store);
    store.readTree = async (name, stand) => {
      const files = await real(name, stand);
      return name === "beta" ? [...files, { path: "leak.txt", data: Buffer.from(`ghp_${"b".repeat(36)}`), mode: 0o644, kind: "file" }] : files;
    };
    const { createApp } = await import("../src/app.js");
    const token = h.quine.config.uiToken;
    const res = await createApp(h.quine).request("/api/export", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify({ global: true }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-quine-skipped-skills")).toBe("beta");
    const file = parse(Buffer.from(await res.arrayBuffer()));
    expect(file.global?.skills?.map((k) => k.name)).toEqual(["alpha"]);
    expect(JSON.stringify(file)).not.toContain(Buffer.from(`ghp_${"b".repeat(36)}`).toString("base64"));
  });
});
