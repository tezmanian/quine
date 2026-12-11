import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { tDe } from "./helpers/i18n";
import { netReasonText, netWarnings, netWarningsOf, workerNetInfo } from "@/lib/worker-net";
import type { SandboxNetReport } from "@/lib/types";

const net = (over: Partial<SandboxNetReport> = {}): SandboxNetReport => ({
  checkedAt: "2026-12-10T10:00:00.000Z",
  ok: true,
  npmAllowed: true,
  hosts: [{ host: "registry.npmjs.org", ok: true }],
  ...over,
});

describe("Warnungen zum Sandbox-Netz", () => {
  it("keine Warnung, wenn alles erreichbar ist oder kein Ergebnis vorliegt", () => {
    expect(netWarningsOf(tDe, net(), true)).toEqual({ lines: [], hint: undefined });
    expect(netWarningsOf(tDe, undefined, true)).toEqual({ lines: [], hint: undefined });
  });

  it("Warntext je Grund", () => {
    const reasons = { "not-allowed": "Host nicht freigegeben", "not-public": "Adresse nicht öffentlich", dns: "Name nicht auflösbar", timeout: "Zeitüberschreitung", port: "Port nicht freigegeben", error: "Fehler" } as const;
    for (const [reason, text] of Object.entries(reasons)) {
      const r = netWarningsOf(tDe, net({ ok: false, hosts: [{ host: "registry.npmjs.org", ok: false, reason: reason as never }] }), true);
      expect(r.lines).toEqual([`Sandbox: registry.npmjs.org nicht erreichbar (${text})`]);
    }
  });

  it("ein unbekannter Grund wird nie ausgegeben, sondern zu „Fehler“", () => {
    expect(netReasonText(tDe, "<script>")).toBe("Fehler");
    expect(netReasonText(tDe, undefined)).toBe("Fehler");
  });

  it("Gesamtfehler des Selbsttests wird gemeldet", () => {
    expect(netWarningsOf(tDe, net({ ok: false, hosts: [], error: "keine Hosts freigegeben" }), false).lines).toEqual(["Sandbox: Netz-Selbsttest nicht möglich (keine Hosts freigegeben)"]);
  });

  it("Hinweis bei nicht freigegebener Registry nur, wenn es Projekte gibt", () => {
    expect(netWarningsOf(tDe, net({ npmAllowed: false }), true).hint).toMatch(/registry\.npmjs\.org ist für die Sandbox nicht freigegeben/);
    expect(netWarningsOf(tDe, net({ npmAllowed: false }), false).hint).toBeUndefined();
    expect(netWarningsOf(tDe, net({ npmAllowed: true }), true).hint).toBeUndefined();
  });

  it("Seitenleiste: nur erreichbare Worker, ohne Doppelte", () => {
    const bad = net({ ok: false, hosts: [{ host: "registry.npmjs.org", ok: false, reason: "not-public" }] });
    const r = netWarnings(tDe, [{ reachable: true, sandboxNet: bad }, { reachable: true, sandboxNet: bad }, { reachable: false, sandboxNet: net({ hosts: [{ host: "x.example", ok: false, reason: "dns" }] }) }, { reachable: true }], true);
    expect(r.lines).toEqual(["Sandbox: registry.npmjs.org nicht erreichbar (Adresse nicht öffentlich)"]);
  });

  it("workerNetInfo: Zeitpunkt und nicht geprüfte Wildcards", () => {
    const format = { dateTime: () => "10.12.2026, 10:00" } as never;
    const info = workerNetInfo({ t: tDe, format }, net({ hosts: [{ host: "*.npmjs.org", ok: true, reason: "not-checked" }] }), true);
    expect(info).toMatchObject({ known: true, checkedAt: "10.12.2026, 10:00", notChecked: ["*.npmjs.org"], lines: [] });
    expect(workerNetInfo({ t: tDe, format }, undefined, true).known).toBe(false);
  });

  it("de und en haben dieselben net-Schlüssel, und jeder Grund des Servers hat einen Text", () => {
    const load = (l: string) => JSON.parse(readFileSync(join(__dirname, `../src/messages/${l}/net.json`), "utf8")).net as Record<string, unknown>;
    const keys = (o: Record<string, unknown>, p = ""): string[] => Object.entries(o).flatMap(([k, v]) => (typeof v === "object" && v !== null ? keys(v as Record<string, unknown>, `${p}${k}.`) : [`${p}${k}`]));
    expect(keys(load("en")).sort()).toEqual(keys(load("de")).sort());
    for (const reason of ["not-allowed", "not-public", "dns", "timeout", "port", "error", "not-checked"]) expect(keys(load("de"))).toContain(`reason.${reason}`);
  });
});
