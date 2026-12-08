import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { MAX_EXPORT_BYTES, MAX_IMPORT_UNPACKED_BYTES } from "../src/transfer/format.js";
import type { ImportPreview } from "../src/transfer/import.js";
import { authFakeState, loginAs, setup, tempDir, type Harness } from "./helpers.js";
import { exportAll, runImport, upload, type Err } from "./import-helpers.js";

vi.setConfig({ testTimeout: 60_000 });

const importsDir = (h: Harness): string => join(h.dataDir, "imports");
const files = (h: Harness): string[] => (existsSync(importsDir(h)) ? readdirSync(importsDir(h)) : []);
/** Einstellbare Grenzen und der Zustand des Dienstes (nur für Tests). */
const internals = (h: Harness): { deps: { maxBytes?: number; maxUnpackedBytes?: number }; busy: boolean } => h.quine.importer as unknown as { deps: { maxBytes?: number; maxUnpackedBytes?: number }; busy: boolean };

const validFile = (over: Record<string, unknown> = {}): Buffer =>
  gzipSync(JSON.stringify({ format: "quine-export", version: 1, exportedAt: "2026-12-08T10:00:00.000Z", source: { quineVersion: "0.1.0" }, included: [], projects: [], ...over }));

describe("Import: Upload", () => {
  it("nimmt die rohe gzip-Datei als Strom, legt sie 0600 unter imports/ ab und liefert eine Vorschau; multipart wird abgewiesen", async () => {
    const h = await setup();
    const r = await upload(h, validFile());
    expect(r.status).toBe(200);
    expect(r.json.importId).toMatch(/^[a-f0-9]{32}$/);
    expect(files(h)).toEqual([`${r.json.importId}.json.gz`]);
    expect(statSync(join(importsDir(h), files(h)[0] ?? "")).mode & 0o777).toBe(0o600);
    expect(statSync(importsDir(h)).mode & 0o777).toBe(0o700);
    expect(r.json.projects).toEqual([]);
    expect(r.json.file).toMatchObject({ quineVersion: "0.1.0", included: [] });
    // eine neue Datei ersetzt die alte (höchstens eine liegt da)
    const r2 = await upload(h, validFile());
    expect(files(h)).toEqual([`${r2.json.importId}.json.gz`]);
    expect((await runImport(h, r.json.importId, {})).status).toBe(404);
    const form = await upload<Err>(h, "--x\r\n", undefined, { "content-type": "multipart/form-data; boundary=x" });
    expect(form.status).toBe(400);
    expect(form.json.error.code).toBe("invalid_upload");
  });

  it("die Grenze gepackt wird beim Schreiben gezählt: mit richtiger, falscher und ohne Content-Length; die Datei ist danach weg", async () => {
    const h = await setup();
    internals(h).deps.maxBytes = 2000;
    const big = gzipSync(randomBytes(20_000));
    expect(big.length).toBeGreaterThan(2000);
    const honest = await upload<Err>(h, big, undefined, { "content-length": String(big.length) });
    expect(honest.status).toBe(413);
    expect(honest.json.error.message).toMatch(/ohne Lauf-Ereignisse/);
    expect(files(h)).toEqual([]);
    const lying = await upload<Err>(h, big, undefined, { "content-length": "10" });
    expect(lying.status).toBe(413);
    expect(files(h)).toEqual([]);
    const none = await upload<Err>(h, big);
    expect(none.status).toBe(413);
    expect(none.json.error.code).toBe("import_too_large");
    expect(files(h)).toEqual([]);
    // danach geht ein kleiner Upload wieder (kein hängender Zustand)
    internals(h).deps.maxBytes = MAX_EXPORT_BYTES;
    expect((await upload(h, validFile())).status).toBe(200);
  });

  it("Grenze entpackt (gzip-Bombe): klein gepackt, groß entpackt → 413 mit Hinweis, Datei gelöscht", async () => {
    const h = await setup();
    internals(h).deps.maxUnpackedBytes = 1024 * 1024;
    const bomb = gzipSync(Buffer.alloc(20 * 1024 * 1024, 0x61));
    expect(bomb.length).toBeLessThan(200_000);
    const r = await upload<Err>(h, bomb);
    expect(r.status).toBe(413);
    expect(r.json.error.message).toMatch(/entpackt/);
    expect(r.json.error.message).toMatch(/ohne Lauf-Ereignisse/);
    expect(files(h)).toEqual([]);
    internals(h).deps.maxUnpackedBytes = MAX_IMPORT_UNPACKED_BYTES;
    expect(MAX_IMPORT_UNPACKED_BYTES).toBe(400 * 1024 * 1024);
    expect(MAX_EXPORT_BYTES).toBe(200 * 1024 * 1024);
  });

  it("klare Fehler für falsche Version, falsches Format, kaputte gzip- und JSON-Datei, leeren Body, unvollständige Datei; nichts bleibt liegen", async () => {
    const h = await setup();
    const cases: [string, Buffer | string, number, string, RegExp][] = [
      ["falsche Version", validFile({ version: 2 }), 422, "unsupported_version", /Version 2.*nur Version 1/],
      ["fehlende Version", validFile({ version: undefined }), 422, "unsupported_version", /Version/],
      ["falsches Format", validFile({ format: "etwas-anderes" }), 422, "invalid_format", /Keine Quine-Exportdatei/],
      ["kein gzip", Buffer.from("das ist kein gzip"), 400, "invalid_gzip", /gzip/],
      ["abgeschnittenes gzip", validFile().subarray(0, 12), 400, "invalid_gzip", /gzip/],
      ["kein JSON", gzipSync("{ kaputt"), 400, "invalid_json", /JSON/],
      ["JSON, aber kein Objekt", gzipSync("[1,2]"), 422, "invalid_format", /Keine Quine-Exportdatei/],
      ["unvollständig", validFile({ projects: undefined }), 422, "invalid_export", /projects/],
      ["Projekt kaputt", validFile({ projects: [{ project: { id: 1 }, settings: {} }] }), 422, "invalid_export", /projects/],
      ["Passwort-Hash im Benutzer", validFile({ users: [{ id: "u", displayName: "x", role: "admin", disabled: false, createdAt: "x", identities: [], passwordHash: "geheim" }] }), 422, "invalid_export", /users/],
      ["leerer Body", "", 400, "empty_upload", /leer/],
    ];
    for (const [name, data, status, code, message] of cases) {
      const r = await upload<Err>(h, data);
      expect([name, r.status, r.json.error.code]).toEqual([name, status, code]);
      expect([name, r.json.error.message]).toEqual([name, expect.stringMatching(message)]);
      expect([name, files(h)]).toEqual([name, []]);
    }
  });
});

describe("Import: importId und Aufbewahrung", () => {
  it("unbekannte importId: 404; kein Pfadausbruch über die importId", async () => {
    const h = await setup();
    const up = await upload(h, validFile());
    const unknown = await runImport(h, "0".repeat(32), {});
    expect(unknown.status).toBe(404);
    expect(unknown.json.error.message).toMatch(/abgelaufen oder unbekannt, bitte erneut hochladen/);
    for (const id of ["../../etc/passwd", `../imports/${up.json.importId}`, `${up.json.importId}/../x`, "", "A".repeat(32), `${up.json.importId}.json.gz`]) {
      const r = await runImport(h, id, {});
      expect([id, r.status]).toEqual([id, 400]);
    }
    expect(files(h)).toEqual([`${up.json.importId}.json.gz`]); // nichts davon hat die Datei angefasst
    expect((await runImport(h, up.json.importId, {})).status).toBe(200);
  });

  it("nach 30 Minuten abgelaufen (Fake-Uhr): 404, die Datei wird gelöscht; vorher gilt sie", async () => {
    let now = new Date("2026-12-08T10:00:00.000Z");
    const h = await setup({ now: () => now });
    const up = await upload(h, validFile());
    expect(up.json.expiresAt).toBe("2026-12-08T10:30:00.000Z");
    now = new Date("2026-12-08T10:29:59.000Z");
    const early = await upload(h, validFile()); // ersetzt die erste
    expect(early.status).toBe(200);
    expect(early.json.expiresAt).toBe("2026-12-08T10:59:59.000Z");
    now = new Date("2026-12-08T10:59:58.000Z");
    const importer = h.quine.importer;
    await importer.sweep();
    expect(files(h)).toHaveLength(1);
    now = new Date("2026-12-08T11:00:01.000Z");
    const late = await runImport(h, early.json.importId, {});
    expect(late.status).toBe(404);
    expect(late.json.error.code).toBe("import_expired");
    await vi.waitFor(() => expect(files(h)).toEqual([]));
    // das regelmäßige Aufräumen löscht auch ohne Zugriff
    const again = await upload(h, validFile());
    now = new Date(now.getTime() + 31 * 60_000);
    await importer.sweep();
    expect(files(h)).toEqual([]);
    expect((await runImport(h, again.json.importId, {})).status).toBe(404);
  });

  it("Aufräumen beim Start: verwaiste Dateien in imports/ verschwinden", async () => {
    const dataDir = tempDir();
    mkdirSync(join(dataDir, "imports"), { recursive: true });
    writeFileSync(join(dataDir, "imports", `${"a".repeat(32)}.json.gz`), "alt");
    writeFileSync(join(dataDir, "imports", "irgendwas.tmp"), "alt");
    const h = await setup({ config: { dataDir } });
    expect(files(h)).toEqual([]);
    // eine Datei ohne Eintrag (verwaist) räumt auch das regelmäßige Aufräumen weg
    mkdirSync(importsDir(h), { recursive: true });
    writeFileSync(join(importsDir(h), `${"b".repeat(32)}.json.gz`), "verwaist");
    await h.quine.importer.sweep();
    expect(files(h)).toEqual([]);
  });

  it("höchstens ein Import zugleich: gleichzeitige Uploads und Anwenden während eines Imports → 409", async () => {
    const h = await setup();
    const [a, b] = await Promise.all([upload<ImportPreview & Err>(h, validFile()), upload<ImportPreview & Err>(h, validFile())]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const ok = a.status === 200 ? a : b;
    const busy = a.status === 409 ? a : b;
    expect(busy.json.error.code).toBe("import_running");
    expect(files(h)).toEqual([`${ok.json.importId}.json.gz`]);
    internals(h).busy = true; // ein Import läuft
    expect((await runImport(h, ok.json.importId, {})).status).toBe(409);
    expect((await upload(h, validFile())).status).toBe(409);
    internals(h).busy = false;
    expect((await runImport(h, ok.json.importId, {})).status).toBe(200);
    expect(files(h)).toEqual([]);
  });

  it("eine große Datei geht durch (keine globale Body-Grenze): 12 MB Lauf-Ereignisse als Strom", async () => {
    const src = await setup();
    const p = await src.project();
    const t = await src.task(p.id);
    const claim = await src.claim({ kinds: ["plan"] });
    expect(claim?.task.id).toBe(t.id);
    const lines = Array.from({ length: 12_000 }, (_, i) => JSON.stringify({ at: "2026-12-08T10:00:00.000Z", seq: i + 1, event: { type: "log", text: `${i}:${"x".repeat(1000)}` } }));
    mkdirSync(join(src.dataDir, "runs"), { recursive: true });
    writeFileSync(join(src.dataDir, "runs", `${claim?.run.id}.jsonl`), `${lines.join("\n")}\n`);
    const exported = await exportAll(src, { projects: [{ id: p.id, tasks: true, events: true }] });
    const target = await setup();
    const r = await upload(target, exported);
    expect(r.status).toBe(200);
    expect(r.json.projects[0]?.eventLines).toBe(12_000);
    const done = await runImport(target, r.json.importId, { projects: { [p.id]: "uebernehmen" } });
    expect(done.status).toBe(200);
    expect(done.json.imported.eventLines).toBe(12_000);
  });
});

describe("Import: nur admin", () => {
  it("member, viewer und ohne Anmeldung bekommen 403/401 auf beide Routen; es entsteht keine Datei", async () => {
    const h = await setup({ auth: { allowedUsers: ["ada", "bob", "carol"] }, env: { QUINE_BOOTSTRAP_ADMIN: "ada" } });
    Object.assign(authFakeState().accounts, { ada: { subject: "1", login: "ada" }, bob: { subject: "2", login: "bob" }, carol: { subject: "3", login: "carol" } });
    const admin = (await loginAs(h, "ada")).json;
    const member = (await loginAs(h, "bob")).json;
    const viewer = (await loginAs(h, "carol")).json;
    await h.quine.storage.auth?.users.update(member.user.id, { role: "member" });
    const preview = await upload(h, validFile(), admin.sessionToken);
    expect(preview.status).toBe(200);
    const call = async (path: string, session: string | undefined, bearer = true): Promise<number> => {
      const res = await createApp(h.quine).request(path, {
        method: "POST",
        headers: { ...(bearer ? { authorization: `Bearer ${h.quine.config.uiToken}` } : {}), ...(session ? { "x-quine-session": session } : {}), "content-type": path.endsWith("preview") ? "application/gzip" : "application/json" },
        body: path.endsWith("preview") ? new Uint8Array(validFile()) : JSON.stringify({ importId: preview.json.importId, decisions: {} }),
      });
      return res.status;
    };
    for (const path of ["/api/import/preview", "/api/import"]) {
      expect([path, "member", await call(path, member.sessionToken)]).toEqual([path, "member", 403]);
      expect([path, "viewer", await call(path, viewer.sessionToken)]).toEqual([path, "viewer", 403]);
      expect([path, "ohne UI-Token", await call(path, undefined, false)]).toEqual([path, "ohne UI-Token", 401]);
      expect([path, "ungültige Sitzung", await call(path, "ungueltig")]).toEqual([path, "ungültige Sitzung", 401]);
    }
    expect(files(h)).toEqual([`${preview.json.importId}.json.gz`]); // nur die des Admins; die abgewiesenen Aufrufe haben nichts abgelegt
    expect(await call("/api/import", admin.sessionToken)).toBe(200);
  });
});
