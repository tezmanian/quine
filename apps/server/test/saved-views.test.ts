import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { asSession, setup } from "./helpers.js";
import { mcpSetup } from "./mcp-helpers.js";
import { MAX_VIEWS_PER_USER, SavedViewStore, cleanQuery } from "../src/saved-views.js";

vi.setConfig({ testTimeout: 60_000 });

type View = { id: string; name: string; scope: string; query: Record<string, string>; isDefault: boolean; userId: string };
const log = { debug() {}, info() {}, warn() {}, error() {} } as never;
const actor = (id: string) => ({ id, displayName: id, role: "viewer" }) as never;

describe("SavedViewStore", () => {
  const make = async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "views-"));
    return { dataDir, store: new SavedViewStore({ dataDir, log, now: () => new Date("2026-12-12T10:00:00Z") }) };
  };

  it("verwirft unbekannte Parameter, leere und zu lange Werte; page wird nie gespeichert", () => {
    expect(cleanQuery("board", { q: "x", page: "2", evil: "1", filter: "", sort: "a".repeat(300), status: 5 })).toEqual({ q: "x" });
    expect(cleanQuery("archive", { from: "2026-01-01", archived: "true", filter: "tickets" })).toEqual({ from: "2026-01-01", archived: "true" });
  });

  it("legt an, listet nur eigene, Namen je Benutzer und Bereich eindeutig", async () => {
    const { store } = await make();
    await store.create(actor("u1"), { name: "Offen", scope: "board", query: { q: "a" }, isDefault: false });
    await store.create(actor("u2"), { name: "Offen", scope: "board", query: {}, isDefault: false });
    await store.create(actor("u1"), { name: "Offen", scope: "archive", query: {}, isDefault: false });
    await expect(store.create(actor("u1"), { name: "offen", scope: "board", query: {}, isDefault: false })).rejects.toMatchObject({ status: 409, code: "view_name_taken" });
    expect((await store.list(actor("u1"))).length).toBe(2);
    expect((await store.list(actor("u1"), "board")).map((v) => v.query)).toEqual([{ q: "a" }]);
    expect((await store.list(actor("u2"))).length).toBe(1);
  });

  it("begrenzt die Zahl je Benutzer", async () => {
    const { store } = await make();
    for (let i = 0; i < MAX_VIEWS_PER_USER; i++) await store.create(actor("u1"), { name: `v${i}`, scope: "board", query: {}, isDefault: false });
    await expect(store.create(actor("u1"), { name: "zu viel", scope: "board", query: {}, isDefault: false })).rejects.toMatchObject({ status: 409, code: "too_many_views" });
    await store.create(actor("u2"), { name: "ok", scope: "board", query: {}, isDefault: false });
  });

  it("höchstens eine Standardansicht je Benutzer und Bereich; Umbenennen; Löschen; fremde Ansicht ist 404", async () => {
    const { store } = await make();
    const a = await store.create(actor("u1"), { name: "A", scope: "board", query: {}, isDefault: true });
    const b = await store.create(actor("u1"), { name: "B", scope: "board", query: {}, isDefault: true });
    const arch = await store.create(actor("u1"), { name: "C", scope: "archive", query: {}, isDefault: true });
    const other = await store.create(actor("u2"), { name: "A", scope: "board", query: {}, isDefault: true });
    const defaults = async (user: string) => (await store.list(actor(user))).filter((v) => v.isDefault).map((v) => v.id).sort();
    expect(await defaults("u1")).toEqual([b.id, arch.id].sort());
    expect(await defaults("u2")).toEqual([other.id]);
    await store.update(actor("u1"), a.id, { isDefault: true });
    expect(await defaults("u1")).toEqual([a.id, arch.id].sort());
    await store.update(actor("u1"), a.id, { isDefault: false });
    expect(await defaults("u1")).toEqual([arch.id]);
    expect((await store.update(actor("u1"), a.id, { name: "Neu" })).name).toBe("Neu");
    await expect(store.update(actor("u1"), a.id, { name: "B" })).rejects.toMatchObject({ code: "view_name_taken" });
    await expect(store.update(actor("u2"), a.id, { name: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(store.remove(actor("u2"), a.id)).rejects.toMatchObject({ status: 404 });
    await store.remove(actor("u1"), a.id);
    expect((await store.list(actor("u1"))).map((v) => v.id)).not.toContain(a.id);
  });

  it("bleibt über einen Neustart erhalten und schreibt atomar (keine temporären Dateien)", async () => {
    const { dataDir, store } = await make();
    await store.create(actor("u1"), { name: "A", scope: "board", query: { q: "x" }, isDefault: true });
    expect(await readdir(dataDir)).toEqual(["saved-views.json"]);
    const again = new SavedViewStore({ dataDir, log, now: () => new Date() });
    expect(await again.list(actor("u1"))).toMatchObject([{ name: "A", query: { q: "x" }, isDefault: true }]);
    expect(JSON.parse(await readFile(join(dataDir, "saved-views.json"), "utf8")).views).toHaveLength(1);
  });

  it("gleichzeitige Schreibvorgänge gehen nicht verloren", async () => {
    const { store } = await make();
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.create(actor("u1"), { name: `v${i}`, scope: "board", query: {}, isDefault: false })));
    expect(await store.list(actor("u1"))).toHaveLength(10);
  });

  it("das UI-Token allein (system) hat keine Ansichten", async () => {
    const { store } = await make();
    await expect(store.list(actor("system"))).rejects.toMatchObject({ status: 400, code: "views_need_user" });
  });
});

describe("API /api/views/saved", () => {
  it("ohne auth-Plugin: 404", async () => {
    const plain = await setup();
    const r = await plain.api<{ error: { code: string } }>("GET", "/api/views/saved");
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("auth_disabled");
    expect((await plain.api("POST", "/api/views/saved", { name: "x", scope: "board" })).status).toBe(404);
  });

  it("ohne Sitzung: kein Zugriff; Viewer darf eigene Ansichten speichern; nie fremde", async () => {
    const m = await mcpSetup();
    expect((await m.h.api("GET", "/api/views/saved")).status).not.toBe(200);
    const viewer = asSession(m.h, m.carol.session);
    const admin = asSession(m.h, m.ada.session);
    const created = await viewer<View>("POST", "/api/views/saved", { name: "Meine", scope: "board", query: { q: "x", page: "3" }, isDefault: true });
    expect(created.status).toBe(201);
    expect(created.json.query).toEqual({ q: "x" });
    expect(created.json.userId).toBe(m.carol.id);
    expect((await viewer<View[]>("GET", "/api/views/saved?scope=board")).json).toHaveLength(1);
    expect((await viewer<View[]>("GET", "/api/views/saved?scope=archive")).json).toHaveLength(0);
    expect((await viewer("GET", "/api/views/saved?scope=nope")).status).toBe(400);
    expect((await admin<View[]>("GET", "/api/views/saved")).json).toHaveLength(0);
    expect((await admin("PATCH", `/api/views/saved/${created.json.id}`, { name: "x" })).status).toBe(404);
    expect((await admin("DELETE", `/api/views/saved/${created.json.id}`)).status).toBe(404);
    const patched = await viewer<View>("PATCH", `/api/views/saved/${created.json.id}`, { name: "Neu", isDefault: false });
    expect(patched.json).toMatchObject({ name: "Neu", isDefault: false });
    expect((await viewer("PATCH", `/api/views/saved/${created.json.id}`, {})).status).toBe(400);
    expect((await viewer("POST", "/api/views/saved", { name: "", scope: "board" })).status).toBe(400);
    expect((await viewer("POST", "/api/views/saved", { name: "x", scope: "andere" })).status).toBe(400);
    expect((await viewer("DELETE", `/api/views/saved/${created.json.id}`)).status).toBe(204);
    expect((await viewer<View[]>("GET", "/api/views/saved")).json).toHaveLength(0);
  });

  it("das UI-Token allein (system) bekommt 400", async () => {
    const m = await mcpSetup();
    expect((await m.h.api("GET", "/api/views/saved")).status).toBe(400);
  });
});
