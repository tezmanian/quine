import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EvidenceStore, REDACTED } from "../src/evidence-store.js";
import { silentLogger } from "../src/log.js";
import { setup, tempDir, type Harness } from "./helpers.js";

// Beispiel-Tokens nur zur Laufzeit zusammensetzen
const ghToken = (): string => ["gh", "p_"].join("") + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4";
const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
const note = (text: string, over: Record<string, unknown> = {}) => ({ claim: "Behauptung", confidence: 0.5, kind: "note", ref: { text }, ...over });

interface Ctx {
  h: Harness;
  store: EvidenceStore;
  projectId: string;
  dir: string;
  secrets: string[];
  screenshots: { on: boolean };
}
async function ctx(limits: { maxFileBytes?: number; maxProjectBytes?: number; orphanGraceMs?: number } = {}): Promise<Ctx> {
  const h = await setup();
  const p = await h.project();
  const dir = tempDir();
  const secrets: string[] = [];
  const screenshots = { on: false };
  const store = new EvidenceStore({ storage: h.quine.storage, dataDir: dir, secrets: () => secrets, screenshotsEnabled: () => screenshots.on, now: () => new Date("2026-12-14T10:00:00Z"), log: silentLogger, ...limits });
  return { h, store, projectId: p.id, dir, secrets, screenshots };
}
const filesOf = (c: Ctx): string[] => (existsSync(join(c.dir, "evidence", c.projectId)) ? readdirSync(join(c.dir, "evidence", c.projectId)) : []);

describe("EvidenceStore: Datensätze", () => {
  it("legt an, liest, listet (neueste zuerst, Filter nach Art) und gibt fremde source als legacy aus", async () => {
    const c = await ctx();
    const a = await c.store.add(c.projectId, note("eins"));
    expect(a).toMatchObject({ kind: "note", deleted: false, ref: { text: "eins" }, confidence: 0.5, coverage: "", limits: "" });
    await c.store.add(c.projectId, { claim: "Test lief", confidence: 1, kind: "test", ref: { command: "pnpm test", result: "green", summary: "ok" } });
    expect((await c.store.get(a.id))?.claim).toBe("Behauptung");
    expect((await c.store.list(c.projectId)).map((e) => e.kind).sort()).toEqual(["note", "test"]);
    expect((await c.store.list(c.projectId, { kind: "test" })).map((e) => e.kind)).toEqual(["test"]);
    expect(await c.store.list(c.projectId, { limit: 1 })).toHaveLength(1);
    const old = await c.h.quine.storage.evidence.insert({ id: "00000000-0000-7000-8000-000000000001", projectId: c.projectId, claim: "alt", source: "semgrep 1.2", confidence: 0.4, coverage: "", limits: "", createdAt: "2026-01-01T00:00:00.000Z" });
    expect(await c.store.get(old.id)).toMatchObject({ kind: "legacy", deleted: false, legacySource: "semgrep 1.2" });
  });

  it("prüft Eingabe: Konfidenz 0..1, leere Behauptung, unbekannte Art, fremde Felder, Projekt muss existieren", async () => {
    const c = await ctx();
    for (const bad of [note("x", { confidence: 1.5 }), note("x", { confidence: -0.1 }), note("x", { claim: "  " }), note("x", { kind: "video" }), { ...note("x"), extra: 1 }, note("")]) {
      await expect(c.store.add(c.projectId, bad)).rejects.toBeTruthy();
    }
    await expect(c.store.add("00000000-0000-7000-8000-000000000009", note("x"))).rejects.toMatchObject({ status: 404 });
    expect(await c.store.list(c.projectId)).toEqual([]);
  });

  it("kürzt Ausschnitte auf 40 Zeilen, auch bei Lauf und Test", async () => {
    const c = await ctx();
    const lines = Array.from({ length: 100 }, (_, i) => `zeile ${i}`).join("\n");
    const s = await c.store.add(c.projectId, { claim: "c", confidence: 0.9, kind: "snippet", ref: { file: "a.ts", from: 1, to: 100, code: lines, origin: "eigenes Repo" } });
    expect((s.ref as { code: string }).code.split("\n")).toHaveLength(40);
    const r = await c.store.add(c.projectId, { claim: "c", confidence: 0.9, kind: "run", ref: { runId: "r", phase: "build", excerpt: lines } });
    expect((r.ref as { excerpt: string }).excerpt.split("\n")).toHaveLength(40);
  });
});

describe("EvidenceStore: Schwärzung", () => {
  it("ersetzt Token-Muster in allen Textfeldern, der Nachweis bleibt erhalten", async () => {
    const c = await ctx();
    const tok = ghToken();
    const e = await c.store.add(c.projectId, { claim: `Token ${tok} gefunden`, confidence: 0.5, coverage: `geprüft ${tok}`, limits: tok, kind: "run", ref: { runId: "r", phase: "build", excerpt: `export X=${tok}\nrest` } });
    const raw = JSON.stringify(await c.h.quine.storage.evidence.get(e.id));
    expect(raw).not.toContain(tok);
    expect(e.claim).toBe(`Token ${REDACTED} gefunden`);
    expect((e.ref as { excerpt: string }).excerpt).toBe(`export X=${REDACTED}\nrest`);
  });

  it("schwärzt vor dem Kürzen: ein Token an der Schnittgrenze bleibt nicht angeschnitten stehen", async () => {
    const c = await ctx();
    const tok = ghToken();
    const excerpt = "a".repeat(5990) + tok + "\nende";
    const e = await c.store.add(c.projectId, { claim: "c", confidence: 0.5, kind: "run", ref: { runId: "r", phase: "build", excerpt } });
    const raw = JSON.stringify(await c.h.quine.storage.evidence.get(e.id));
    expect(raw).not.toContain(tok.slice(0, 10));
    expect((e.ref as { excerpt: string }).excerpt).toContain(REDACTED.slice(0, 5));
  });

  it("ersetzt bekannte Secrets in mehreren Kodierungen", async () => {
    const c = await ctx();
    const secret = ["geheim", "Wert", "12345"].join("-");
    c.secrets.push(secret);
    const forms = [secret, Buffer.from(secret).toString("hex"), Buffer.from(secret).toString("base64"), encodeURIComponent(`${secret}/x y`), JSON.stringify(`a"${secret}`).slice(1, -1)];
    const e = await c.store.add(c.projectId, note(forms.join(" | ")));
    const text = (e.ref as { text: string }).text;
    for (const form of forms) expect(text).not.toContain(form.replace(/=+$/, ""));
    expect(text).toContain(REDACTED);
  });

  it("schwärzt Schlüsselblöcke bis zum Ende", async () => {
    const c = await ctx();
    const pem = ["-----BEGIN RSA PRIV", "ATE KEY-----"].join("") + "\nMIIEabc\n" + ["-----END RSA PRIV", "ATE KEY-----"].join("");
    const e = await c.store.add(c.projectId, note(`vor\n${pem}\nnach`));
    expect((e.ref as { text: string }).text).toBe(`vor\n${REDACTED}\nnach`);
  });
});

describe("EvidenceStore: Dateien", () => {
  it("legt unter <dataDir>/evidence/<projekt>/<sha256> ab, schwärzt Logs vor dem Speichern, zählt Duplikate einmal", async () => {
    const c = await ctx();
    const tok = ghToken();
    const ref = await c.store.saveFile(c.projectId, Buffer.from(`log ${tok}\nende`), { name: "../../build.log" });
    const stored = `log ${REDACTED}\nende`;
    expect(ref).toEqual({ name: "build.log", sha256: sha(stored), bytes: Buffer.byteLength(stored) });
    expect(readFileSync(join(c.dir, "evidence", c.projectId, ref.sha256), "utf8")).toBe(stored);
    expect(await c.store.saveFile(c.projectId, Buffer.from(`log ${tok}\nende`), { name: "zweit.log" })).toMatchObject({ sha256: ref.sha256 });
    expect(filesOf(c)).toEqual([ref.sha256]);
    expect(await c.store.projectBytes(c.projectId)).toBe(ref.bytes);
  });

  it("5 MB je Datei (413), leer und Binärdaten (400), Projekt muss existieren", async () => {
    const c = await ctx({ maxFileBytes: 100 });
    await expect(c.store.saveFile(c.projectId, Buffer.alloc(101, "a"), { name: "x" })).rejects.toMatchObject({ status: 413, code: "evidence_too_large" });
    await expect(c.store.saveFile(c.projectId, Buffer.alloc(0), { name: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(c.store.saveFile(c.projectId, Buffer.from([1, 2, 0, 3]), { name: "x" })).rejects.toMatchObject({ status: 400, code: "invalid_evidence_file" });
    await expect(c.store.saveFile(c.projectId, PNG, { name: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(c.store.saveFile("00000000-0000-7000-8000-000000000009", Buffer.from("a"), { name: "x" })).rejects.toMatchObject({ status: 404 });
    expect(filesOf(c)).toEqual([]);
  });

  it("Standardgrenzen: 5 MB je Datei, 200 MB je Projekt", async () => {
    const c = await ctx();
    expect(c.store.maxFileBytes).toBe(5 * 1024 * 1024);
    await expect(c.store.saveFile(c.projectId, Buffer.alloc(5 * 1024 * 1024 + 1, "a"), { name: "x" })).rejects.toMatchObject({ status: 413 });
    expect((await c.store.saveFile(c.projectId, Buffer.alloc(5 * 1024 * 1024, "a"), { name: "x" })).bytes).toBe(5 * 1024 * 1024);
  });

  it("Projektlimit: Summe der Dateien, parallele Uploads überschreiten es nicht", async () => {
    const c = await ctx({ maxFileBytes: 100, maxProjectBytes: 250 });
    const results = await Promise.allSettled([1, 2, 3, 4, 5].map((i) => c.store.saveFile(c.projectId, Buffer.alloc(100, String(i)), { name: `f${i}` })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(3);
    expect(rejected[0]?.reason).toMatchObject({ status: 413, code: "evidence_too_large" });
    expect(await c.store.projectBytes(c.projectId)).toBe(200);
    // gleicher Inhalt zählt nicht noch einmal, auch wenn das Limit knapp ist
    const again = await c.store.saveFile(c.projectId, Buffer.alloc(100, "1"), { name: "wieder" }).catch((e: unknown) => e);
    expect(again).toMatchObject({ bytes: 100 });
    expect(readdirSync(join(c.dir, "evidence", c.projectId)).every((n) => /^[0-9a-f]{64}$/.test(n))).toBe(true);
  });

  it("Screenshots: nur mit Einstellung, nur PNG, nicht geschwärzt", async () => {
    const c = await ctx();
    await expect(c.store.saveFile(c.projectId, PNG, { name: "s.png", screenshot: true })).rejects.toMatchObject({ status: 403, code: "screenshots_disabled" });
    c.screenshots.on = true;
    await expect(c.store.saveFile(c.projectId, Buffer.from("kein png"), { name: "s.png", screenshot: true })).rejects.toMatchObject({ status: 400 });
    const ref = await c.store.saveFile(c.projectId, PNG, { name: "s.png", screenshot: true });
    expect(ref).toEqual({ name: "s.png", sha256: sha(PNG), bytes: PNG.length });
    const e = await c.store.add(c.projectId, { claim: "Seite sieht so aus", confidence: 0.8, kind: "screenshot", ref: { ...ref, page: "/board" } });
    expect(e.kind).toBe("screenshot");
    c.screenshots.on = false;
    await expect(c.store.add(c.projectId, { claim: "c", confidence: 0.8, kind: "screenshot", ref: { ...ref, page: "/board" } })).rejects.toMatchObject({ status: 403 });
  });

  it("Pfad-Ausbruch: Projekt-ID und Hash werden geprüft, ein Verweis auf eine fehlende Datei wird abgelehnt", async () => {
    const c = await ctx();
    await expect(c.store.saveFile("../x", Buffer.from("a"), { name: "x" })).rejects.toMatchObject({ status: 400 });
    await expect(c.store.removeProject("../..")).rejects.toMatchObject({ status: 400 });
    await expect(c.store.add(c.projectId, { claim: "c", confidence: 0.5, kind: "test", ref: { command: "x", result: "red", summary: "", file: { name: "a", sha256: "../../../etc/passwd", bytes: 1 } } })).rejects.toBeTruthy();
    await expect(c.store.add(c.projectId, { claim: "c", confidence: 0.5, kind: "test", ref: { command: "x", result: "red", summary: "", file: { name: "a", sha256: "b".repeat(64), bytes: 1 } } })).rejects.toMatchObject({ status: 400, code: "invalid_evidence_file" });
    const ref = await c.store.saveFile(c.projectId, Buffer.from("abc"), { name: "a" });
    await expect(c.store.add(c.projectId, { claim: "c", confidence: 0.5, kind: "test", ref: { command: "x", result: "red", summary: "", file: { ...ref, bytes: 99 } } })).rejects.toMatchObject({ code: "invalid_evidence_file" });
  });

  it("readFile prüft den Hash erneut (409 bei Abweichung)", async () => {
    const c = await ctx();
    const ref = await c.store.saveFile(c.projectId, Buffer.from("inhalt"), { name: "a.log" });
    const e = await c.store.add(c.projectId, { claim: "c", confidence: 0.5, kind: "run", ref: { runId: "r", phase: "build", excerpt: "x", file: ref } });
    expect((await c.store.readFile(e.id))?.bytes.toString()).toBe("inhalt");
    writeFileSync(join(c.dir, "evidence", c.projectId, ref.sha256), "manipuliert");
    await expect(c.store.readFile(e.id)).rejects.toMatchObject({ status: 409, code: "evidence_corrupt" });
    const plain = await c.store.add(c.projectId, note("ohne Datei"));
    expect(await c.store.readFile(plain.id)).toBeUndefined();
  });
});

describe("EvidenceStore: Löschen", () => {
  it("remove setzt einen Löschmarker, leert Inhalt und löscht die Datei (nicht, solange ein anderer Nachweis sie braucht)", async () => {
    const c = await ctx();
    const ref = await c.store.saveFile(c.projectId, Buffer.from("log"), { name: "a.log" });
    const mk = () => c.store.add(c.projectId, { claim: "geheim", confidence: 0.5, kind: "run", ref: { runId: "r", phase: "build", excerpt: "x", file: ref } });
    const a = await mk();
    const b = await mk();
    const removed = await c.store.remove(a.id);
    expect(removed).toMatchObject({ id: a.id, deleted: true, kind: "run", claim: "" });
    expect(removed).not.toHaveProperty("ref");
    expect(filesOf(c)).toEqual([ref.sha256]);
    await c.store.remove(b.id);
    expect(filesOf(c)).toEqual([]);
    expect(await c.store.remove(b.id)).toMatchObject({ deleted: true }); // zweites Mal ohne Fehler
    expect((await c.store.get(a.id))?.deleted).toBe(true); // Datensatz bleibt
    await expect(c.store.remove("00000000-0000-7000-8000-000000000009")).rejects.toMatchObject({ status: 404 });
  });

  it("removeProject löscht den Ordner und markiert alle Nachweise des Projekts, andere Projekte bleiben", async () => {
    const c = await ctx();
    const other = await c.h.project({ name: "anderes" });
    const ref = await c.store.saveFile(c.projectId, Buffer.from("log"), { name: "a.log" });
    const otherRef = await c.store.saveFile(other.id, Buffer.from("fremd"), { name: "b.log" });
    await c.store.add(c.projectId, note("eins"));
    await c.store.add(c.projectId, { claim: "c", confidence: 0.5, kind: "run", ref: { runId: "r", phase: "build", excerpt: "x", file: ref } });
    const keep = await c.store.add(other.id, note("bleibt"));
    expect(await c.store.removeProject(c.projectId)).toEqual({ records: 2 });
    expect(existsSync(join(c.dir, "evidence", c.projectId))).toBe(false);
    expect((await c.store.list(c.projectId)).every((e) => e.deleted)).toBe(true);
    expect(await c.store.get(keep.id)).toMatchObject({ deleted: false });
    expect(existsSync(join(c.dir, "evidence", other.id, otherRef.sha256))).toBe(true);
    expect(await c.store.removeProject(c.projectId)).toEqual({ records: 0 });
  });
});

describe("EvidenceStore: Serialisierung und Aufräumen", () => {
  const NOW = new Date("2026-12-14T10:00:00Z");
  const age = (c: Ctx, sha256: string, ms: number): void => {
    const t = new Date(NOW.getTime() - ms);
    utimesSync(join(c.dir, "evidence", c.projectId, sha256), t, t);
  };
  const runOf = (file: { name: string; sha256: string; bytes: number }) => ({ claim: "c", confidence: 0.5, kind: "run", ref: { runId: "r", phase: "build", excerpt: "x", file } });

  it("paralleles add und remove auf dieselbe Datei: ein erfolgreiches add behält seine Datei", async () => {
    for (let i = 0; i < 5; i++) {
      const c = await ctx();
      const ref = await c.store.saveFile(c.projectId, Buffer.from(`log ${i}`), { name: "a.log" });
      const a = await c.store.add(c.projectId, runOf(ref));
      const [added] = await Promise.allSettled([c.store.add(c.projectId, runOf(ref)), c.store.remove(a.id)]);
      if (added.status === "fulfilled") {
        const read = await c.store.readFile(added.value.id);
        expect(read?.bytes.toString("utf8")).toBe(`log ${i}`);
      } else {
        expect(added.reason).toMatchObject({ status: 400 });
      }
    }
  });

  it("verwaister Upload wird nach der Schonfrist aufgeräumt, wenn das Projektlimit erreicht ist", async () => {
    const c = await ctx({ maxProjectBytes: 10, orphanGraceMs: 60_000 });
    const first = await c.store.saveFile(c.projectId, Buffer.from("123456789"), { name: "a.log" });
    await expect(c.store.saveFile(c.projectId, Buffer.from("abcdefghi"), { name: "b.log" })).rejects.toMatchObject({ status: 413 });
    expect(filesOf(c)).toEqual([first.sha256]); // frisch: bleibt innerhalb der Schonfrist
    age(c, first.sha256, 120_000);
    const second = await c.store.saveFile(c.projectId, Buffer.from("abcdefghi"), { name: "b.log" });
    expect(filesOf(c)).toEqual([second.sha256]);
  });

  it("erneuter Upload einer alten, verwaisten Datei (gleicher Inhalt) erneuert die Schonfrist: das folgende add findet sie", async () => {
    const c = await ctx({ orphanGraceMs: 60_000 });
    const ref = await c.store.saveFile(c.projectId, Buffer.from("gleich"), { name: "a.log" });
    age(c, ref.sha256, 120_000); // alt und nie referenziert
    const again = await c.store.saveFile(c.projectId, Buffer.from("gleich"), { name: "a.log" });
    expect(again.sha256).toBe(ref.sha256);
    expect(await c.store.sweepProjectOrphans(c.projectId)).toBe(0);
    const added = await c.store.add(c.projectId, runOf(again));
    expect((await c.store.readFile(added.id))?.bytes.toString("utf8")).toBe("gleich");
  });

  it("referenzierte Dateien werden nie aufgeräumt", async () => {
    const c = await ctx({ orphanGraceMs: 60_000 });
    const ref = await c.store.saveFile(c.projectId, Buffer.from("log"), { name: "a.log" });
    await c.store.add(c.projectId, runOf(ref));
    age(c, ref.sha256, 10_000_000);
    expect(await c.store.sweepProjectOrphans(c.projectId)).toBe(0);
    expect(filesOf(c)).toEqual([ref.sha256]);
  });

  it("sweepAll räumt alte verwaiste Dateien und .tmp-Reste, lässt andere Projekte mit frischen Dateien unberührt", async () => {
    const c = await ctx({ orphanGraceMs: 60_000 });
    const other = await c.h.project({ name: "anderes" });
    const old = await c.store.saveFile(c.projectId, Buffer.from("alt"), { name: "a.log" });
    const fresh = await c.store.saveFile(other.id, Buffer.from("neu"), { name: "b.log" });
    const tmp = join(c.dir, "evidence", c.projectId, ".tmp-abc");
    writeFileSync(tmp, "x");
    const past = new Date(NOW.getTime() - 120_000);
    utimesSync(tmp, past, past);
    age(c, old.sha256, 120_000);
    expect(await c.store.sweepAll()).toBe(2);
    expect(filesOf(c)).toEqual([]);
    expect(existsSync(join(c.dir, "evidence", other.id, fresh.sha256))).toBe(true);
  });
});
