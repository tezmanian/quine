import { describe, expect, it } from "vitest";
import { AUDIT_CSV_HEADER, AUDIT_EXPORT_MAX_ROWS, CSV_BOM, auditCsv, csvCell, csvRow } from "../src/audit-csv.js";
import type { AuditEntry } from "../src/audit-log.js";

const entry = (over: Partial<AuditEntry> = {}): AuditEntry => ({
  id: "i1",
  at: "2026-12-12T10:00:00.000Z",
  actor: { kind: "user", id: "u1", name: "Ada" },
  action: "task.cancel",
  projectId: "p1",
  target: { type: "task", id: "t1" },
  result: "ok",
  ...over,
});

describe("CSV", () => {
  it("Quoting nach RFC 4180: Komma, Anführungszeichen und Zeilenumbruch", () => {
    expect(csvCell("einfach")).toBe("einfach");
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('sie sagte "hi"')).toBe('"sie sagte ""hi"""');
    expect(csvCell("zwei\nZeilen")).toBe('"zwei\nZeilen"');
    expect(csvCell("zwei\r\nZeilen")).toBe('"zwei\r\nZeilen"');
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(42)).toBe("42");
    expect(csvRow(["a", "b,c"])).toBe('a,"b,c"\r\n');
  });

  it.each(["=1+1", "+1", "-1", "@SUM(A1)", "\tx", "\rx"])("Formel-Injektion: %j wird mit ' maskiert", (value) => {
    expect(csvCell(value).replace(/^"/, "")).toMatch(/^'/);
  });

  it("ein Minus mitten im Text bleibt unverändert", () => {
    expect(csvCell("a-b")).toBe("a-b");
  });

  it("Datei: BOM, Kopfzeile, eine Zeile je Eintrag, CRLF; Namen mit Komma und Formel werden geschützt", () => {
    const text = auditCsv([entry(), entry({ actor: { kind: "ticket", id: "github:evil", name: "=cmd|' /C calc'!A0" }, detail: 'a, "b"', result: "denied", status: 403 })]);
    expect(text.startsWith(CSV_BOM)).toBe(true);
    const lines = text.slice(1).split("\r\n");
    expect(lines[0]).toBe(AUDIT_CSV_HEADER.join(","));
    expect(lines[1]).toBe("2026-12-12T10:00:00.000Z,user,Ada (u1),task.cancel,p1,task,t1,ok,");
    expect(lines[2]).toContain("'=cmd|' /C calc'!A0 (github:evil)");
    expect(lines[2]).toContain('"a, ""b"""');
    expect(lines[2]).toContain("denied (403)");
    expect(lines[3]).toBe("");
  });

  it("die Obergrenze ist festgelegt", () => {
    expect(AUDIT_EXPORT_MAX_ROWS).toBe(50_000);
  });
});
