import { describe, expect, it } from "vitest";
import { tDe } from "./helpers/i18n";
import { actionLabel, actorText, auditExportHref, auditHref, auditQuery, canViewAudit, parseAuditParams, projectText, resultLabel, targetText } from "@/lib/audit";
import { settingsTabs } from "@/components/settings-nav";

describe("Audit-Log: Filter ↔ Query", () => {
  it("liest gültige Parameter aus der URL, Unbrauchbares fällt weg", () => {
    expect(parseAuditParams({ from: "2026-12-01", to: "2026-12-12", actor: " ada ", project: "p1", action: "task", result: "denied", cursor: "2026-12-12:3" })).toEqual({
      from: "2026-12-01",
      to: "2026-12-12",
      actor: "ada",
      project: "p1",
      action: "task",
      result: "denied",
      cursor: "2026-12-12:3",
    });
    expect(parseAuditParams({ from: "gestern", to: "2026-02-31", result: "egal", actor: "", action: "x".repeat(81) })).toEqual({});
    expect(parseAuditParams({ actor: ["a", "b"] })).toEqual({ actor: "a" });
  });

  it("Query für den Server: project wird zu projectId, der Cursor nur auf Wunsch", () => {
    const params = parseAuditParams({ from: "2026-12-01", project: "p1", action: "plan", cursor: "2026-12-01:2" });
    expect(auditQuery(params)).toBe("from=2026-12-01&projectId=p1&action=plan");
    expect(auditQuery(params, { withCursor: true, limit: 50 })).toBe("from=2026-12-01&projectId=p1&action=plan&limit=50&cursor=2026-12-01%3A2");
    expect(auditQuery({})).toBe("");
  });

  it("Adressen: Seite mit Filtern (und Cursor), Export ohne Cursor", () => {
    const params = parseAuditParams({ actor: "Ada B", cursor: "2026-12-01:2" });
    expect(auditHref({})).toBe("/admin/audit");
    expect(auditHref({ actor: "Ada B" }, "2026-12-01:2")).toBe("/admin/audit?actor=Ada+B&cursor=2026-12-01%3A2");
    expect(auditHref(params)).not.toContain("cursor");
    expect(auditExportHref(params)).toBe("/api/audit/export?actor=Ada+B");
    expect(auditExportHref({})).toBe("/api/audit/export");
  });
});

describe("Audit-Log: Rechte", () => {
  it("global (Admin) oder Maintainer in mindestens einem Projekt", () => {
    expect(canViewAudit(undefined)).toBe(false);
    expect(canViewAudit({ actions: { viewAudit: true } })).toBe(true);
    expect(canViewAudit({ actions: { viewAudit: false }, projects: { a: { role: "viewer", rights: [], actions: { viewAudit: false } } } })).toBe(false);
    expect(canViewAudit({ actions: { viewAudit: false }, projects: { a: { role: "maintainer", rights: [], actions: { viewAudit: true } } } })).toBe(true);
  });

  it("der Reiter „Audit-Log“ erscheint nur mit showAudit", () => {
    expect(settingsTabs(false, false, tDe).map((t) => t.label)).toEqual(["Allgemein"]);
    expect(settingsTabs(false, false, tDe, false, false, false, true).map((t) => t.label)).toEqual(["Allgemein", "Audit-Log"]);
  });
});

describe("Audit-Log: Anzeige", () => {
  const entry = { actor: { kind: "user" as const, id: "u1", name: "Ada" }, target: { type: "task", id: "t1" } };

  it("Aktionen, Ergebnisse und Ziele haben Texte; Unbekanntes zeigt den Schlüssel", () => {
    expect(actionLabel(tDe, "task.cancel")).toBe("Aufgabe abgebrochen");
    expect(actionLabel(tDe, "plugin.first-admin")).toBe("Ersten Admin angelegt");
    expect(actionLabel(tDe, "neu.unbekannt")).toBe("neu.unbekannt");
    expect(resultLabel(tDe, "denied")).toBe("abgewiesen");
    expect(targetText(tDe, entry)).toBe("Aufgabe t1");
    expect(targetText(tDe, { target: { type: "audit", id: "" } })).toBe("Audit-Log");
  });

  it("Wer: Name, bei gleichem Namen die ID, bei Token mit Kürzel", () => {
    expect(actorText(entry)).toBe("Ada");
    expect(actorText({ actor: { kind: "system", id: "system", name: "system" } })).toBe("system");
    expect(actorText({ actor: { kind: "token", id: "u1", name: "Ada", tokenId: "0123456789abcdef" } })).toBe("Ada (01234567)");
  });

  it("Projektname, sonst die ID", () => {
    const names = new Map([["p1", "Widgets"]]);
    expect(projectText(names, "p1")).toBe("Widgets");
    expect(projectText(names, "gelöscht")).toBe("gelöscht");
    expect(projectText(names, undefined)).toBe("");
  });
});
