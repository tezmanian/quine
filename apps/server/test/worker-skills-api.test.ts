import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SkillFile } from "../src/skill-validate.js";
import { TOKEN, setup } from "./helpers.js";
import { skillMd } from "./skill-fixtures.js";

vi.setConfig({ testTimeout: 60_000 });

const files = (name: string): SkillFile[] => [
  { path: "SKILL.md", data: Buffer.from(skillMd(name)), mode: 0o644, kind: "file" },
  { path: "run.sh", data: Buffer.from("#!/bin/sh\necho hi\n"), mode: 0o755, kind: "file" },
];
const bearer = { authorization: `Bearer ${TOKEN}` };

async function withSkill() {
  const h = await setup();
  const added = await h.quine.skillStore.add(files("demo"), { source: "upload", by: "ada" });
  return { h, ...added, hash: h.quine.skillStore.ref("demo")?.hash ?? "" };
}

describe("Worker-API der Skill-Sammlung", () => {
  it("verlangt das Worker-Token (401 ohne und mit falschem Token)", async () => {
    const { h, stand } = await withSkill();
    for (const token of [null, "falsch"]) {
      expect((await h.worker("/skills/resolve", { skills: [] }, token)).status).toBe(401);
    }
    expect((await h.request("GET", `/worker/skills/demo/${stand}`)).status).toBe(401);
    expect((await h.request("GET", `/worker/skills/demo/${stand}`, undefined, { authorization: "Bearer falsch" })).status).toBe(401);
  });

  it("resolve liefert je Eintrag found, Hash und Dateizahl; unbekannter Stand → found:false", async () => {
    const { h, stand, hash } = await withSkill();
    const res = await h.worker<{ skills: { name: string; stand: string; found: boolean; hash?: string; files?: number }[] }>("/skills/resolve", {
      skills: [{ name: "demo", stand }, { name: "demo", stand: "0".repeat(16) }, { name: "fehlt", stand }],
    });
    expect(res.status).toBe(200);
    expect(res.json.skills).toEqual([
      { name: "demo", stand, found: true, hash, files: 2 },
      { name: "demo", stand: "0".repeat(16), found: false },
      { name: "fehlt", stand, found: false },
    ]);
  });

  it.each([
    ["ungültiger Name", { skills: [{ name: "../x", stand: "0".repeat(16) }] }],
    ["ungültiger Stand", { skills: [{ name: "demo", stand: "xyz" }] }],
    ["zusätzliches Feld", { skills: [{ name: "demo", stand: "0".repeat(16), x: 1 }] }],
    ["mehr als 100 Einträge", { skills: Array.from({ length: 101 }, () => ({ name: "demo", stand: "0".repeat(16) })) }],
  ])("resolve lehnt %s ab (400)", async (_n, body) => {
    const { h } = await withSkill();
    expect((await h.worker("/skills/resolve", body)).status).toBe(400);
  });

  it("GET liefert Manifest und Base64-Dateien, die zum Hash passen", async () => {
    const { h, stand, hash } = await withSkill();
    const res = await h.request<{ name: string; stand: string; hash: string; files: { path: string; sha256: string; exec: boolean; data: string }[] }>("GET", `/worker/skills/demo/${stand}`, undefined, bearer);
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ name: "demo", stand, hash });
    expect(res.json.files.map((f) => f.path)).toEqual(["SKILL.md", "run.sh"]);
    for (const f of res.json.files) expect(createHash("sha256").update(Buffer.from(f.data, "base64")).digest("hex")).toBe(f.sha256);
    expect(res.json.files.find((f) => f.path === "run.sh")?.exec).toBe(true);
    // Hash über die kanonische Dateiliste stimmt mit dem des Index überein
    const { treeHash } = await import("../src/skill-validate.js");
    expect(treeHash(res.json.files.map((f) => ({ path: f.path, data: Buffer.from(f.data, "base64"), mode: f.exec ? 0o755 : 0o644 })))).toBe(hash);
  });

  it("404 bei falschem Stand oder Namen, auch bei ungültiger Form", async () => {
    const { h, stand } = await withSkill();
    for (const path of [`/worker/skills/demo/${"0".repeat(16)}`, `/worker/skills/fehlt/${stand}`, "/worker/skills/demo/xyz", `/worker/skills/DEMO/${stand}`]) {
      expect((await h.request("GET", path, undefined, bearer)).status).toBe(404);
    }
  });

  it("409 skill_corrupt bei manipulierter Datei im Speicher", async () => {
    const { h, stand } = await withSkill();
    writeFileSync(join(h.dataDir, "skills", "demo", stand, "tree", "SKILL.md"), "manipuliert");
    const res = await h.request<{ error: { code: string } }>("GET", `/worker/skills/demo/${stand}`, undefined, bearer);
    expect(res.status).toBe(409);
    expect(res.json.error.code).toBe("skill_corrupt");
    // resolve meldet den beschädigten Stand als nicht gefunden
    const r = await h.worker<{ skills: { found: boolean }[] }>("/skills/resolve", { skills: [{ name: "demo", stand }] });
    expect(r.json.skills[0]?.found).toBe(false);
  });
});
