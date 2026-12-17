import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUTOMATION_FORMATS } from "../src/automations.js";
import { AUDIT_FORMATS, MAX_FINDINGS, MAX_TITLE_FIELD, PARSERS, cleanField, countBySeverity, parseAudit, syntheticAdvisoryId, type Finding } from "../src/audit-parsers.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "audit");
const fixture = (name: string): string => readFileSync(join(dir, name), "utf8");

function ok(format: Parameters<typeof parseAudit>[0], output: string): { findings: Finding[]; dropped: number } {
  const r = parseAudit(format, output);
  if (!r.ok) throw new Error(`erwartet: lesbar, war: ${r.reason}`);
  return r;
}

describe("Formate", () => {
  it("jedes Format der Automatisierung hat einen Parser", () => {
    expect([...AUTOMATION_FORMATS]).toEqual([...AUDIT_FORMATS]);
    expect(Object.keys(PARSERS).sort()).toEqual([...AUDIT_FORMATS].sort());
  });
});

describe("npm-audit (echte Ausgaben von npm 10 und pnpm 9)", () => {
  it("liest npm ab Version 7: ein Befund je Meldung, GHSA aus der URL, Schweregrad der Meldung", () => {
    const { findings } = ok("npm-audit", fixture("npm-audit.json"));
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.advisoryId).sort()).toEqual(["GHSA-vh95-rmgr-6w4m", "GHSA-xvch-5gv4-984h"]);
    const critical = findings.find((f) => f.advisoryId === "GHSA-xvch-5gv4-984h") as Finding;
    expect(critical).toMatchObject({ package: "minimist", severity: "critical", fixedVersion: "1.2.8", path: "node_modules/minimist", title: "Prototype Pollution in minimist" });
    expect(findings.find((f) => f.advisoryId === "GHSA-vh95-rmgr-6w4m")?.severity).toBe("moderate");
  });

  it("liest das ältere Format (pnpm): Version, Pfad, behobene Version, GHSA-ID", () => {
    const { findings } = ok("npm-audit", fixture("pnpm-audit.json"));
    expect(findings.length).toBe(4);
    const vitest = findings.find((f) => f.package === "vitest") as Finding;
    expect(vitest.severity).toBe("critical");
    expect(vitest.advisoryId).toBe("GHSA-5xrq-8626-4rwp");
    expect(vitest.version).not.toBe("");
    expect(vitest.path).toContain(" → ");
    expect(vitest.fixedVersion).toMatch(/\d/);
    expect(countBySeverity(findings)).toEqual({ low: 1, moderate: 1, high: 1, critical: 1 });
  });

  it("leerer Bericht: gültig, 0 Befunde", () => {
    expect(ok("npm-audit", '{"auditReportVersion":2,"vulnerabilities":{},"metadata":{}}').findings).toEqual([]);
    expect(ok("npm-audit", '{"actions":[],"advisories":{},"muted":[],"metadata":{}}').findings).toEqual([]);
  });

  it("ein Verweis auf ein anderes Paket (via als Text) ist kein eigener Befund", () => {
    const out = JSON.stringify({ vulnerabilities: { app: { name: "app", severity: "high", via: ["lib"], range: "*", nodes: [] } } });
    expect(ok("npm-audit", out).findings).toEqual([]);
  });

  it("Fehlerbericht des Werkzeugs und falsches Format sind Fehler, nie 0 Befunde", () => {
    for (const out of ['{"error":{"code":"ENOAUDIT","summary":"x"}}', '{"results":[]}', "[]", '"text"', "null"]) {
      const r = parseAudit("npm-audit", out);
      expect(r.ok, out).toBe(false);
    }
  });
});

describe("composer-audit (nach der Dokumentation nachgebaut, nicht lokal erzeugt)", () => {
  it("liest Befunde je Paket; GHSA aus den Quellen, sonst CVE, sonst Advisory-ID; Schweregrad fehlt = moderate mit Vermerk", () => {
    const { findings } = ok("composer-audit", fixture("composer-audit.json"));
    expect(findings).toHaveLength(2);
    const symfony = findings.find((f) => f.package === "symfony/http-kernel") as Finding;
    expect(symfony).toMatchObject({ advisoryId: "GHSA-h7vf-5wrv-9fhv", severity: "high", version: ">=4.4.0,<4.4.50|>=5.4.0,<5.4.20" });
    const twig = findings.find((f) => f.package === "twig/twig") as Finding;
    expect(twig.advisoryId).toBe("PKSA-5y8f-qk4c-nwq6");
    expect(twig.severity).toBe("moderate");
    expect(twig.note).toContain("unbekannt");
  });

  it("PHP schreibt eine leere Liste als []: gültig, 0 Befunde", () => {
    expect(ok("composer-audit", '{"advisories":[],"abandoned":[]}').findings).toEqual([]);
    expect(ok("composer-audit", '{"advisories":{}}').findings).toEqual([]);
  });

  it("falsches Format und kaputte Einträge sind Fehler", () => {
    expect(parseAudit("composer-audit", '{"vulnerabilities":{}}').ok).toBe(false);
    expect(parseAudit("composer-audit", '{"advisories":{"a/b":[{"title":5}]}}').ok).toBe(false);
    expect(parseAudit("composer-audit", '{"advisories":"x"}').ok).toBe(false);
  });
});

describe("osv (nach der Dokumentation nachgebaut, nicht lokal erzeugt)", () => {
  it("liest Befunde je Paket: ID, Version, behobene Version, Pfad der Quelle, Schweregrad aus der Datenbank oder dem CVSS-Wert", () => {
    const { findings } = ok("osv", fixture("osv.json"));
    expect(findings).toHaveLength(2);
    expect(findings.find((f) => f.package === "minimist")).toMatchObject({ advisoryId: "GHSA-xvch-5gv4-984h", version: "1.2.0", severity: "critical", fixedVersion: "1.2.6", path: "/workspace/package-lock.json" });
    // ohne database_specific.severity: Stufe aus dem CVSS-Wert der Gruppe (5.3 = moderate)
    expect(findings.find((f) => f.package === "Django")).toMatchObject({ advisoryId: "PYSEC-2021-98", severity: "moderate", fixedVersion: "3.1.8" });
    expect(findings.find((f) => f.package === "Django")?.note).toBeUndefined();
  });

  it("ohne Schweregrad und ohne Wert: moderate mit Vermerk", () => {
    const out = JSON.stringify({ results: [{ packages: [{ package: { name: "x", version: "1" }, vulnerabilities: [{ id: "OSV-1" }] }] }] });
    expect(ok("osv", out).findings[0]).toMatchObject({ severity: "moderate", note: expect.stringContaining("unbekannt") });
  });

  it("leerer oder nicht numerischer max_severity bleibt moderate mit Vermerk (nicht low)", () => {
    for (const max of ["", "  ", "n/a"]) {
      const out = JSON.stringify({ results: [{ packages: [{ package: { name: "x", version: "1" }, vulnerabilities: [{ id: "OSV-1" }], groups: [{ ids: ["OSV-1"], max_severity: max }] }] }] });
      expect(ok("osv", out).findings[0], JSON.stringify(max)).toMatchObject({ severity: "moderate", note: expect.stringContaining("unbekannt") });
    }
  });

  it("leere Ergebnisse sind gültig; fehlendes results ist ein Fehler", () => {
    expect(ok("osv", '{"results":[]}').findings).toEqual([]);
    expect(ok("osv", '{"results":null}').findings).toEqual([]);
    expect(parseAudit("osv", "{}").ok).toBe(false);
    expect(parseAudit("osv", '{"results":{}}').ok).toBe(false);
    expect(parseAudit("osv", '{"results":[{"packages":[{"package":5}]}]}').ok).toBe(false);
  });
});

describe("gemeinsame Regeln", () => {
  it("kaputtes JSON, leere Ausgabe und Text sind Fehler mit festem Grund", () => {
    for (const format of AUDIT_FORMATS) {
      for (const out of ["", "   ", "{", "Keine Befunde gefunden", '{"a":']) {
        const r = parseAudit(format, out);
        expect(r.ok, `${format}: ${out}`).toBe(false);
        if (!r.ok) expect(r.reason).not.toContain(out === "" ? "\u0000" : out.trim() || "\u0000");
      }
    }
  });

  it("jedes Format liefert dieselbe Form", () => {
    for (const [format, file] of [["npm-audit", "npm-audit.json"], ["npm-audit", "pnpm-audit.json"], ["composer-audit", "composer-audit.json"], ["osv", "osv.json"]] as const) {
      for (const f of ok(format, fixture(file)).findings) {
        expect(typeof f.package).toBe("string");
        expect(f.package).not.toBe("");
        expect(["low", "moderate", "high", "critical"]).toContain(f.severity);
        expect(f.advisoryId).not.toBe("");
        expect(typeof f.version).toBe("string");
      }
    }
  });

  it("fehlende Advisory-ID: stabile ID aus Paket und Titel", () => {
    const out = JSON.stringify({ results: [{ packages: [{ package: { name: "p", version: "1" }, vulnerabilities: [{ id: "" }] }] }] });
    expect(parseAudit("osv", out).ok).toBe(true);
    const composer = (title: string): string => JSON.stringify({ advisories: { "a/b": [{ packageName: "a/b", title, affectedVersions: "<1" }] } });
    const one = ok("composer-audit", composer("Titel A")).findings[0] as Finding;
    const again = ok("composer-audit", composer("Titel A")).findings[0] as Finding;
    const other = ok("composer-audit", composer("Titel B")).findings[0] as Finding;
    expect(one.advisoryId).toBe(again.advisoryId);
    expect(one.advisoryId).toBe(syntheticAdvisoryId("a/b", "Titel A"));
    expect(one.advisoryId).not.toBe(other.advisoryId);
    expect(one.advisoryId).toMatch(/^NOID-[0-9a-f]{12}$/);
  });

  it("dedupliziert nach Advisory-ID und Paket und behält den höheren Schweregrad", () => {
    const entry = (severity: string): object => ({ advisoryId: "X-1", packageName: "a/b", title: "t", affectedVersions: "<1", severity });
    const out = JSON.stringify({ advisories: { "a/b": [entry("low"), entry("critical"), entry("high")], "c/d": [{ ...entry("low"), packageName: "c/d" }] } });
    const { findings } = ok("composer-audit", out);
    expect(findings).toHaveLength(2);
    expect(findings.find((f) => f.package === "a/b")?.severity).toBe("critical");
  });

  it("Gesamtlimit je Ausgabe: der Rest wird gezählt, nicht still verworfen", () => {
    const advisories = Object.fromEntries(Array.from({ length: MAX_FINDINGS + 7 }, (_, i) => [`v/p${i}`, [{ advisoryId: `A-${i}`, packageName: `v/p${i}`, title: "t", affectedVersions: "<1", severity: "low" }]]));
    const r = ok("composer-audit", JSON.stringify({ advisories }));
    expect(r.findings).toHaveLength(MAX_FINDINGS);
    expect(r.dropped).toBe(7);
  });

  it("Feldlimit: lange Texte werden gekürzt (mit Auslassungszeichen)", () => {
    const out = JSON.stringify({ advisories: { "a/b": [{ advisoryId: "A-1", packageName: "a/b", title: "x".repeat(5000), affectedVersions: "<1", severity: "low" }] } });
    const title = (ok("composer-audit", out).findings[0] as Finding).title as string;
    expect(title.length).toBe(MAX_TITLE_FIELD);
    expect(title.endsWith("…")).toBe(true);
  });

  it("Steuerzeichen, Links, spitze Klammern und Backticks werden aus fremdem Text entfernt; Paketnamen bleiben unverändert", () => {
    const evil = "Titel\u0000 ‮[klick](https://evil.example/x) <script>alert(1)</script> `code` www.evil.example\nzweite Zeile";
    const out = JSON.stringify({ advisories: { "@scope/pkg": [{ advisoryId: "A-1", packageName: "@scope/pkg", title: evil, affectedVersions: "<1", severity: "high" }] } });
    const f = ok("composer-audit", out).findings[0] as Finding;
    expect(f.package).toBe("@scope/pkg");
    const title = f.title as string;
    expect(title).not.toMatch(/https?:|www\.|[<>`\u0000‮\n]/);
    expect(title).toContain("Titel");
    expect(title).toContain("[Link entfernt]");
  });

  it("cleanField: einzeilig, ohne unsichtbare Zeichen", () => {
    expect(cleanField("a​\tb\r\nc", 50)).toBe("a b c");
  });

  it("ein Befund ohne Paketnamen ist nicht lesbar", () => {
    expect(parseAudit("composer-audit", '{"advisories":[{"title":"t"}]}').ok).toBe(false);
  });
});
