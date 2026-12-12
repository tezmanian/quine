import { appendFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AUDIT_ACTIONS, AUDIT_SKIPPED_ROUTES, AuditLog, auditActionOf, auditActorOf, auditTargetOf, describeBody, redactText, type AuditInput } from "../src/audit-log.js";
import { ROUTE_RIGHTS } from "../src/roles.js";
import { tempDir } from "./helpers.js";

const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const warnings: string[] = [];
const logger = { ...silent, warn: (m: string) => void warnings.push(m) };

function make(start = "2026-12-12T10:00:00.000Z", extra: { secrets?: string[]; errors?: unknown[] } = {}): { audit: AuditLog; dir: string; set: (iso: string) => void } {
  const dir = tempDir();
  let current = new Date(start);
  const audit = new AuditLog({ dataDir: dir, log: logger, now: () => current, ...(extra.secrets ? { secrets: () => extra.secrets as string[] } : {}), reportError: (e) => void extra.errors?.push(e) });
  return { audit, dir, set: (iso) => void (current = new Date(iso)) };
}

const input = (over: Partial<AuditInput> = {}): AuditInput => ({
  actor: { kind: "user", id: "u1", name: "Ada" },
  action: "task.cancel",
  projectId: "p1",
  target: { type: "task", id: "t1" },
  result: "ok",
  ...over,
});

describe("AuditLog", () => {
  it("schreibt einen Eintrag und liest ihn zurück; Tagesdatei je UTC-Tag", async () => {
    const { audit, dir, set } = make();
    await audit.record(input());
    set("2026-12-13T00:00:01.000Z");
    await audit.record(input({ action: "task.retry" }));
    expect(readdirSync(join(dir, "audit")).sort()).toEqual(["2026-12-12.jsonl", "2026-12-13.jsonl"]);
    const page = await audit.list({});
    expect(page.entries.map((e) => e.action)).toEqual(["task.retry", "task.cancel"]); // neueste zuerst
    expect(page.entries[1]).toMatchObject({ at: "2026-12-12T10:00:00.000Z", actor: { kind: "user", id: "u1", name: "Ada" }, projectId: "p1", target: { type: "task", id: "t1" }, result: "ok" });
    expect(page.entries[1]?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(page.next).toBeUndefined();
  });

  it("parallele Schreibvorgänge gehen nicht verloren und bleiben in Reihenfolge", async () => {
    const { audit } = make();
    await Promise.all(Array.from({ length: 40 }, (_, i) => audit.record(input({ target: { type: "task", id: `t${i}` } }))));
    const page = await audit.list({}, { limit: 500 });
    expect(page.entries).toHaveLength(40);
    expect(page.entries.map((e) => e.target.id)).toEqual(Array.from({ length: 40 }, (_, i) => `t${39 - i}`));
    expect(new Set(page.entries.map((e) => e.id)).size).toBe(40);
  });

  it("Filter: Zeitraum, Person, Projekt, Aktion (Präfix), Ergebnis", async () => {
    const { audit, set } = make();
    await audit.record(input({ action: "task.cancel" }));
    set("2026-12-14T09:00:00.000Z");
    await audit.record(input({ action: "plan.approve", actor: { kind: "user", id: "u2", name: "Bob Beispiel" }, projectId: "p2", result: "denied" }));
    set("2026-12-15T09:00:00.000Z");
    await audit.record(input({ action: "settings.update", projectId: undefined, actor: { kind: "system", id: "system", name: "system" } }));
    const ids = async (f: Parameters<AuditLog["list"]>[0]): Promise<string[]> => (await audit.list(f)).entries.map((e) => e.action);
    expect(await ids({})).toEqual(["settings.update", "plan.approve", "task.cancel"]);
    expect(await ids({ from: "2026-12-14T00:00:00.000Z" })).toEqual(["settings.update", "plan.approve"]);
    expect(await ids({ to: "2026-12-14T23:59:59.999Z" })).toEqual(["plan.approve", "task.cancel"]);
    expect(await ids({ from: "2026-12-14T00:00:00.000Z", to: "2026-12-14T23:59:59.999Z" })).toEqual(["plan.approve"]);
    expect(await ids({ actor: "u2" })).toEqual(["plan.approve"]);
    expect(await ids({ actor: "beispiel" })).toEqual(["plan.approve"]);
    expect(await ids({ projectId: "p1" })).toEqual(["task.cancel"]);
    expect(await ids({ action: "task" })).toEqual(["task.cancel"]);
    expect(await ids({ result: "denied" })).toEqual(["plan.approve"]);
  });

  it("Cursor: Seiten über Tagesgrenzen, ohne Doppelte und Lücken", async () => {
    const { audit, set } = make();
    for (let day = 10; day <= 12; day++) {
      set(`2026-12-${day}T08:00:00.000Z`);
      for (let i = 0; i < 4; i++) await audit.record(input({ target: { type: "task", id: `${day}-${i}` } }));
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const r = await audit.list({}, { limit: 5, ...(cursor ? { cursor } : {}) });
      seen.push(...r.entries.map((e) => e.target.id));
      cursor = r.next;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(12);
    expect(new Set(seen).size).toBe(12);
    expect(seen[0]).toBe("12-3");
    expect(seen.at(-1)).toBe("10-0");
    await expect(audit.list({}, { cursor: "kaputt" })).rejects.toMatchObject({ code: "invalid_cursor" });
  });

  it("eine kaputte Zeile wird mit Warnung übersprungen, die übrigen bleiben lesbar", async () => {
    const { audit, dir } = make();
    await audit.record(input({ action: "task.cancel" }));
    appendFileSync(join(dir, "audit", "2026-12-12.jsonl"), "das ist kein JSON\n{\"id\":1}\n");
    await audit.record(input({ action: "task.retry" }));
    warnings.length = 0;
    const page = await audit.list({});
    expect(page.entries.map((e) => e.action)).toEqual(["task.retry", "task.cancel"]);
    expect(warnings.some((w) => w.includes("kaputte Zeile"))).toBe(true);
  });

  it("ohne Ordner ist das Log leer; ein Schreibfehler wird gemeldet und wirft nicht", async () => {
    const errors: unknown[] = [];
    const { audit, dir } = make(undefined, { errors });
    expect((await audit.list({})).entries).toEqual([]);
    writeFileSync(join(dir, "audit"), "ich bin eine Datei"); // der Ordner lässt sich nicht anlegen
    await expect(audit.record(input())).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it("prune: löscht nur Tagesdateien ganz vor der Frist", async () => {
    const { audit, dir, set } = make("2026-06-14T12:00:00.000Z");
    await audit.record(input());
    set("2026-06-15T12:00:00.000Z");
    await audit.record(input());
    set("2026-12-12T12:00:00.000Z");
    expect(await audit.prune(180)).toBe(1); // 2026-06-14 endet genau vor der Grenze (15.06. 12:00 minus …)
    expect(readdirSync(join(dir, "audit"))).toEqual(["2026-06-15.jsonl"]);
  });
});

describe("Schwärzung", () => {
  const SECRET = "geheimer-wert-12345";
  const TOKEN = "ghp_" + "a".repeat(36);

  it("bekannte Secrets und Token-Muster stehen nie im Log, in keinem Feld", async () => {
    const { audit, dir } = make(undefined, { secrets: [SECRET] });
    await audit.record(input({ actor: { kind: "user", id: "u1", name: `Ada ${SECRET}` }, target: { type: "secret", id: `x-${TOKEN}` }, detail: `Wert ${SECRET} und ${TOKEN}`, code: SECRET }));
    const raw = readFileSync(join(dir, "audit", "2026-12-12.jsonl"), "utf8");
    expect(raw).not.toContain(SECRET);
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain("a".repeat(36));
  });

  it("describeBody nennt nur Namen, bei empfindlichen Feldern „geändert“ und die Länge, nie den Wert", () => {
    const text = describeBody({ name: "Projekt X", apiToken: SECRET, password: "pw-pw-pw", "runs.retentionDays": 5, nested: { secretKey: SECRET, ok: 1 }, [TOKEN]: "x" }) ?? "";
    expect(text).toContain("name");
    expect(text).toContain("apiToken: geändert (Länge 19)");
    expect(text).toContain("password: geändert (Länge 8)");
    expect(text).toContain("nested.secretKey: geändert (Länge 19)");
    expect(text).toContain("nested.ok");
    for (const forbidden of [SECRET, "pw-pw-pw", "Projekt X", TOKEN]) expect(text).not.toContain(forbidden);
    expect(describeBody("kein Objekt")).toBeUndefined();
    expect(describeBody({})).toBeUndefined();
  });

  it("redactText kürzt lange Texte", () => {
    expect(redactText("x".repeat(400), [], 50)).toHaveLength(50);
    expect(redactText(`a ${SECRET}`, [SECRET])).toBe("a ***");
  });
});

describe("Akteur und Aktionen", () => {
  it("auditActorOf: system, Token, Benutzer", () => {
    expect(auditActorOf({ id: "system", displayName: "system", role: "admin" })).toMatchObject({ kind: "system", id: "system" });
    expect(auditActorOf({ id: "u1", displayName: "Ada", role: "member", userRole: "admin", tokenMax: "member", tokenId: "tok1" })).toEqual({ kind: "token", id: "u1", name: "Ada", tokenId: "tok1" });
    expect(auditActorOf({ id: "u1", displayName: "Ada", role: "admin" })).toEqual({ kind: "user", id: "u1", name: "Ada" });
  });

  it("jede schreibende Route hat einen Aktionsschlüssel (oder ist ausdrücklich ausgenommen)", () => {
    const missing = Object.entries(ROUTE_RIGHTS)
      .filter(([key, right]) => !key.startsWith("GET ") && right !== "public" && !AUDIT_SKIPPED_ROUTES.has(key) && AUDIT_ACTIONS[key] === undefined)
      .map(([key]) => key);
    expect(missing).toEqual([]);
    for (const key of Object.keys(AUDIT_ACTIONS)) expect([key, key in ROUTE_RIGHTS]).toEqual([key, true]);
    expect(auditActionOf("POST /api/neu/:id")).toBe("api.post.neu-:id".replace(":", "-").replace("--", "-"));
  });

  it("auditTargetOf: letzter Pfadparameter, sonst die Wurzel", () => {
    expect(auditTargetOf("POST /api/tasks/:id/cancel", "/api/tasks/abc/cancel")).toEqual({ type: "task", id: "abc" });
    expect(auditTargetOf("PUT /api/projects/:id/members/:userId", "/api/projects/p1/members/u9")).toEqual({ type: "user", id: "u9" });
    expect(auditTargetOf("PATCH /api/settings", "/api/settings")).toEqual({ type: "settings", id: "global" });
    expect(auditTargetOf("PUT /api/plugins/*", "/api/plugins/@quine%2Fplugin-x/config")).toEqual({ type: "plugin", id: "@quine/plugin-x/config" });
    expect(auditTargetOf("POST /api/tasks", "/api/tasks")).toEqual({ type: "task", id: "" });
  });
});
