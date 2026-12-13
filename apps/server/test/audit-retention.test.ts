import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit-log.js";
import { AuditRetention } from "../src/audit-retention.js";
import { REGISTRY, type IntSettingDef } from "../src/settings.js";
import { tempDir } from "./helpers.js";

const silent = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined };
const DEF = REGISTRY.find((e): e is IntSettingDef => e.key === "audit.retentionDays" && e.type === "int") as IntSettingDef;

function setup(days: number | undefined) {
  const dir = tempDir();
  let current = new Date("2026-01-01T12:00:00.000Z");
  const audit = new AuditLog({ dataDir: dir, log: silent, now: () => current });
  const settings = { resolve: (def: IntSettingDef) => ({ value: days ?? def.default }) } as never;
  const retention = new AuditRetention({ audit, settings, log: silent });
  const write = async (iso: string): Promise<void> => {
    current = new Date(iso);
    await audit.record({ actor: { kind: "system", id: "system", name: "system" }, action: "x.y", target: { type: "t", id: "1" }, result: "ok" });
  };
  const files = (): string[] => readdirSync(join(dir, "audit")).sort();
  return { retention, write, files, now: (iso: string) => void (current = new Date(iso)) };
}

describe("Aufbewahrung des Audit-Logs", () => {
  it("Einstellung: Standard 180 Tage, 1 bis 3650, global, Abschnitt audit", () => {
    expect(DEF).toMatchObject({ default: 180, min: 1, max: 3650, scope: "global", section: "audit" });
  });

  it("Standard 180 Tage: ältere Tagesdateien verschwinden, jüngere bleiben", async () => {
    const s = setup(undefined);
    await s.write("2026-01-01T08:00:00.000Z");
    await s.write("2026-06-01T08:00:00.000Z");
    await s.write("2026-12-01T08:00:00.000Z");
    s.now("2026-12-12T12:00:00.000Z"); // Grenze: 2026-06-15 12:00
    expect(await s.retention.run()).toBe(2);
    expect(s.files()).toEqual(["2026-12-01.jsonl"]);
  });

  it("geänderte Einstellung gilt beim nächsten Lauf", async () => {
    const s = setup(10);
    await s.write("2026-12-01T08:00:00.000Z");
    await s.write("2026-12-10T08:00:00.000Z");
    s.now("2026-12-12T12:00:00.000Z");
    expect(await s.retention.run()).toBe(1);
    expect(s.files()).toEqual(["2026-12-10.jsonl"]);
  });

  it("Tagesdatei genau an der Grenze: Der Tag, der noch in die Frist hineinreicht, bleibt", async () => {
    const s = setup(180);
    await s.write("2026-06-14T23:59:59.000Z"); // endet um 2026-06-15 00:00 – vor der Grenze 12:00 → weg
    await s.write("2026-06-15T00:00:00.000Z"); // endet 2026-06-16 00:00 – nach der Grenze → bleibt
    s.now("2026-12-12T12:00:00.000Z");
    await s.retention.run();
    expect(s.files()).toEqual(["2026-06-15.jsonl"]);
    s.now("2026-12-13T00:00:00.000Z"); // Grenze 2026-06-16 00:00: Der Tag endet genau dort → weg
    await s.retention.run();
    expect(s.files()).toEqual([]);
  });

  it("ohne Ordner ist ein Lauf leer", async () => {
    const dir = tempDir();
    const audit = new AuditLog({ dataDir: dir, log: silent, now: () => new Date() });
    const r = new AuditRetention({ audit, settings: { resolve: () => ({ value: 180 }) } as never, log: silent });
    expect(await r.run()).toBe(0);
  });
});
