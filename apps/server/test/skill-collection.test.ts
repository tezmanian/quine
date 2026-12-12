import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SkillStore, KEEP_STANDS } from "../src/skill-collection.js";
import { standOf, type SkillFile } from "../src/skill-validate.js";
import { skillMd } from "./skill-fixtures.js";
import { silentLogger } from "../src/log.js";

const f = (path: string, data: string, mode?: number): SkillFile => ({ path, data: Buffer.from(data), kind: "file", ...(mode === undefined ? {} : { mode }) });
const tree = (v: string, name = "demo"): SkillFile[] => [f("SKILL.md", skillMd(name, "Beschreibung", v)), f("run.sh", "echo", 0o755)];
const mk = (usage?: ConstructorParameters<typeof SkillStore>[0]["usage"], warn?: string[]) => {
  const dataDir = mkdtempSync(join(tmpdir(), "skills-"));
  let t = 0;
  const log = { ...silentLogger, warn: (m: string) => void warn?.push(m) };
  return { dataDir, store: new SkillStore({ dataDir, log, now: () => new Date(1_700_000_000_000 + ++t * 1000), ...(usage ? { usage } : {}) }) };
};

describe("SkillStore", () => {
  it("legt Stand unter <name>/<stand> ab, mit Ausführungsbit, Index und Hash", async () => {
    const { store, dataDir } = mk();
    const r = await store.add(tree("a"), { source: "upload", by: "ada" });
    expect(r).toEqual({ name: "demo", stand: standOf(tree("a")), created: true });
    expect(statSync(join(dataDir, "skills/demo", r.stand, "tree/run.sh")).mode & 0o111).not.toBe(0);
    const index = JSON.parse(readFileSync(join(dataDir, "skills/index.json"), "utf8"));
    expect(index.skills.demo).toMatchObject({ current: r.stand, stands: [{ source: "upload", addedBy: "ada", scripts: true, files: 2 }] });
    expect(store.ref("demo")?.hash).toHaveLength(64);
    const again = await store.add(tree("a"), { source: "upload", by: "bob" });
    expect(again.created).toBe(false);
    expect((await store.get("demo"))?.stands).toHaveLength(1);
  });
  it("neuer Inhalt = neuer Stand, der alte bleibt lesbar", async () => {
    const { store } = mk();
    const a = await store.add(tree("a"), { source: "upload", by: "ada" });
    const b = await store.add(tree("b"), { source: "upload", by: "ada" });
    expect(b.stand).not.toBe(a.stand);
    expect((await store.get("demo"))?.current).toBe(b.stand);
    expect((await store.readTree("demo", a.stand)).map((x) => x.path).sort()).toEqual(["SKILL.md", "run.sh"]);
    expect((await store.manifest("demo", a.stand))?.files[1]).toMatchObject({ path: "run.sh", exec: true });
  });
  it("ungültige Skills werden abgelehnt (422) und nichts wird geschrieben", async () => {
    const { store, dataDir } = mk();
    await expect(store.add([f("x.md", "x")], { source: "upload", by: "a" })).rejects.toMatchObject({ status: 422 });
    expect(existsSync(join(dataDir, "skills/index.json"))).toBe(false);
  });
  it("kaputter Index = leer, mit Warnung", async () => {
    const warn: string[] = [];
    const { store, dataDir } = mk(undefined, warn);
    await store.add(tree("a"), { source: "upload", by: "a" });
    writeFileSync(join(dataDir, "skills/index.json"), "{kaputt");
    const fresh = new SkillStore({ dataDir, log: { ...silentLogger, warn: (m: string) => void warn.push(m) }, now: () => new Date() });
    await fresh.load();
    expect(await fresh.list()).toEqual([]);
    expect(warn.join()).toContain("index.json");
  });
  it("Veränderung auf der Platte wird beim Lesen erkannt", async () => {
    const { store, dataDir } = mk();
    const r = await store.add(tree("a"), { source: "upload", by: "a" });
    writeFileSync(join(dataDir, "skills/demo", r.stand, "tree/SKILL.md"), "manipuliert");
    await expect(store.readTree("demo", r.stand)).rejects.toThrow();
  });
  it("gleichzeitige Schreiber werden serialisiert", async () => {
    const { store } = mk();
    await Promise.all(["a", "b", "c", "d"].map((v, i) => store.add(tree(v, `s${i}`), { source: "upload", by: "x" })));
    expect((await store.list()).map((s) => s.name)).toEqual(["s0", "s1", "s2", "s3"]);
  });
  it("Löschen: 409 mit Profil oder laufendem Lauf, sonst frei; Aufräumen nur unbenutzter alter Stände", async () => {
    let profiles: string[] = [];
    let active = new Set<string>();
    const { store, dataDir } = mk({ profiles: async () => profiles, activeStands: async () => active });
    const stands: string[] = [];
    for (let i = 0; i < KEEP_STANDS + 3; i++) stands.push((await store.add(tree(`v${i}`), { source: "upload", by: "a" })).stand);
    active = new Set([`demo@${stands[0]}`]);
    expect(await store.prune()).toBe(2); // 6 Stände: behalten die letzten 3, plus Stand 0 (Lauf)
    expect(existsSync(join(dataDir, "skills/demo", stands[0] as string))).toBe(true);
    expect(existsSync(join(dataDir, "skills/demo", stands[1] as string))).toBe(false);
    await expect(store.removeStand("demo", stands[0] as string)).rejects.toMatchObject({ status: 409 });
    await expect(store.removeStand("demo", stands[5] as string)).rejects.toMatchObject({ status: 409 }); // aktuell
    profiles = ["global/implementer"];
    await expect(store.remove("demo")).rejects.toMatchObject({ status: 409 });
    profiles = [];
    await expect(store.remove("demo")).rejects.toMatchObject({ status: 409 }); // Lauf
    active = new Set();
    await store.remove("demo");
    expect(await store.list()).toEqual([]);
    expect(existsSync(join(dataDir, "skills/demo"))).toBe(false);
  });
});
