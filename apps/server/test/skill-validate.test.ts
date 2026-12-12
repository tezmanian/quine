import { describe, expect, it } from "vitest";
import { MAX_SKILL_BYTES, MAX_SKILL_FILES, standOf, treeHash, validateSkillTree, type SkillFile } from "../src/skill-validate.js";
import { ZipError, readZip, writeZip } from "../src/skill-zip.js";
import { skillMd } from "./skill-fixtures.js";

const f = (path: string, data: string | Buffer, extra: Partial<SkillFile> = {}): SkillFile => ({ path, data: Buffer.from(data), kind: "file", ...extra });
const ok = (name = "demo"): SkillFile[] => [f("SKILL.md", skillMd(name))];

describe("validateSkillTree", () => {
  it("akzeptiert einen minimalen Skill und meldet Kennzahlen", () => {
    const r = validateSkillTree([...ok(), f("notes/a.md", "x")], { expectedName: "demo" });
    expect(r).toMatchObject({ ok: true, info: { name: "demo", description: "Macht etwas Nützliches", scripts: false, files: 2 } });
  });
  it("SKILL.md fehlt, ohne Frontmatter, falscher Name, ohne description", () => {
    expect(validateSkillTree([f("a.md", "x")]).errors.join()).toContain("SKILL.md fehlt");
    expect(validateSkillTree([f("SKILL.md", "kein Frontmatter")]).errors.join()).toContain("Frontmatter");
    expect(validateSkillTree(ok("demo"), { expectedName: "andere" }).errors.join()).toContain("passt nicht");
    expect(validateSkillTree([f("SKILL.md", "---\nname: demo\n---\n")]).errors.join()).toContain("description");
    expect(validateSkillTree([f("SKILL.md", "---\nname: ../x\ndescription: d\n---\n")]).ok).toBe(false);
  });
  it("Grenzen: 200 Dateien und 5 MB", () => {
    const many = [...ok(), ...Array.from({ length: MAX_SKILL_FILES }, (_, i) => f(`d/${i}.md`, "x"))];
    expect(validateSkillTree(many).errors.join()).toContain("200 Dateien");
    expect(validateSkillTree([...ok(), f("big.bin", Buffer.alloc(MAX_SKILL_BYTES + 1, 1))]).errors.join()).toContain("größer");
    expect(validateSkillTree([...ok(), ...Array.from({ length: MAX_SKILL_FILES - 1 }, (_, i) => f(`d/${i}.md`, "x"))]).ok).toBe(true);
  });
  it.each(["../x.md", "/etc/passwd", "a/../b", "a\\b", "a:b", "a/\u0001b", ".git/config", "a//b", "C:/x"])("lehnt den Pfad %j ab", (path) => {
    expect(validateSkillTree([...ok(), f(path, "x")]).ok).toBe(false);
  });
  it("lehnt Symlinks, Geräte und Pfad-Duplikate ab", () => {
    expect(validateSkillTree([...ok(), f("l", "SKILL.md", { kind: "symlink" })]).errors.join()).toContain("Symlinks");
    expect(validateSkillTree([...ok(), f("d", "", { kind: "other" })]).ok).toBe(false);
    expect(validateSkillTree([...ok(), f("A.md", "1"), f("a.md", "2")]).errors.join()).toContain("doppelt");
  });
  it("lehnt Zugangsdaten per Dateiname und Muster ab, ohne den Fund auszugeben", () => {
    const token = `ghp_${"a".repeat(36)}`;
    const names = [".env", ".env.local", "id_rsa", "key.pem", "credentials.json", "sub/.npmrc"];
    for (const n of names) expect(validateSkillTree([...ok(), f(n, "x")]).errors.join(), n).toContain("Zugangsdaten");
    expect(validateSkillTree([...ok(), f(".env.example", "A=1")]).ok).toBe(true);
    const r = validateSkillTree([...ok(), f("notes.md", `Token: ${token}`), f("k.txt", "-----BEGIN RSA PRIVATE KEY-----\nabc")]);
    expect(r.ok).toBe(false);
    expect(r.errors.join()).toContain("notes.md");
    expect(JSON.stringify(r)).not.toContain(token);
    expect(JSON.stringify(r)).not.toContain("abc");
  });
  it("erkennt Skripte (Endung, Ausführungsbit, Shebang)", () => {
    expect(validateSkillTree([...ok(), f("run.sh", "echo")]).info?.scripts).toBe(true);
    expect(validateSkillTree([...ok(), f("tool", "x", { mode: 0o755 })]).info?.scripts).toBe(true);
    expect(validateSkillTree([...ok(), f("tool", "#!/usr/bin/env node\n")]).info?.scripts).toBe(true);
  });
  it("Stand ist stabil (unabhängig von der Reihenfolge) und ändert sich mit Inhalt und Ausführungsbit", () => {
    const a = [f("SKILL.md", skillMd("demo")), f("x.md", "1")];
    expect(standOf(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(standOf([...a].reverse())).toBe(standOf(a));
    expect(standOf([a[0] as SkillFile, f("x.md", "2")])).not.toBe(standOf(a));
    expect(standOf([a[0] as SkillFile, f("x.md", "1", { mode: 0o755 })])).not.toBe(standOf(a));
    expect(treeHash(a)).toHaveLength(64);
  });
});

describe("readZip", () => {
  it("liest gespeicherte und gepackte Einträge samt Rechten und Symlinks", () => {
    const zip = writeZip([{ path: "SKILL.md", data: Buffer.from("hallo"), deflate: true }, { path: "run.sh", data: Buffer.from("x"), mode: 0o755 }, { path: "l", data: Buffer.from("SKILL.md"), symlink: true }]);
    const e = readZip(zip, { maxEntries: 10, maxTotalBytes: 1000 });
    expect(e.map((x) => [x.path, x.kind])).toEqual([["SKILL.md", "file"], ["run.sh", "file"], ["l", "symlink"]]);
    expect(e[0]?.data.toString()).toBe("hallo");
    expect((e[1]?.mode ?? 0) & 0o111).not.toBe(0);
  });
  it("Zip-Bombe: entpackte Größe wird vor dem Entpacken geprüft", () => {
    const zip = writeZip([{ path: "a", data: Buffer.alloc(100_000, 0), deflate: true }]);
    expect(() => readZip(zip, { maxEntries: 10, maxTotalBytes: 1000 })).toThrow(ZipError);
  });
  it("lügende Größenangabe wird erkannt", () => {
    const zip = writeZip([{ path: "a", data: Buffer.alloc(5000, 1), deflate: true }]);
    const at = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    zip.writeUInt32LE(10, at + 24); // usize im Zentralverzeichnis kleiner als echt
    expect(() => readZip(zip, { maxEntries: 10, maxTotalBytes: 100_000 })).toThrow(ZipError);
  });
  it("Zip-Slip bleibt als Pfad sichtbar und wird von der Prüfung abgelehnt", () => {
    const e = readZip(writeZip([{ path: "../evil.md", data: Buffer.from("x") }]), { maxEntries: 10, maxTotalBytes: 100 });
    expect(e[0]?.path).toBe("../evil.md");
    expect(validateSkillTree([...ok(), { path: e[0]?.path ?? "", data: e[0]?.data ?? Buffer.alloc(0) }]).ok).toBe(false);
  });
  it("Müll, zu viele Einträge, Verschlüsselung", () => {
    expect(() => readZip(Buffer.from("kein zip, nur Text, aber lang genug für die Prüfung"), { maxEntries: 5, maxTotalBytes: 10 })).toThrow(ZipError);
    expect(() => readZip(writeZip(Array.from({ length: 6 }, (_, i) => ({ path: `f${i}`, data: Buffer.from("x") }))), { maxEntries: 5, maxTotalBytes: 100 })).toThrow(ZipError);
    const zip = writeZip([{ path: "a", data: Buffer.from("x") }]);
    zip.writeUInt16LE(1, zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 8);
    expect(() => readZip(zip, { maxEntries: 5, maxTotalBytes: 100 })).toThrow(/Verschl/);
  });
});
