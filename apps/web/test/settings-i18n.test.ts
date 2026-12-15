import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { getCatalog } from "@/i18n/messages";
import { fieldFromDef, groupMessageKey, settingMessageKey, sectionsFor } from "@/lib/settings-form";
import type { SettingDef } from "@/lib/types";
import { tDe, tEn } from "./helpers/i18n";
import { formatMissing, missingSettingKeys } from "./helpers/settings-keys";

/**
 * Das Register des Servers (apps/server/src/settings.ts) lässt sich hier nicht importieren (zod, Pfade des Servers); deshalb liest
 * der Test die Einträge per Regex aus dem Quelltext: Kennung, Label, Beschreibung, Optionsbeschriftungen und die Abschnitte.
 */
const source = readFileSync(resolve(__dirname, "../../server/src/settings.ts"), "utf8");
const STR = String.raw`"((?:[^"\\]|\\.)*)"`;
const unq = (text: string | undefined): string => JSON.parse(`"${text}"`) as string;

const sections = [...source.slice(source.indexOf("export const SECTIONS"), source.indexOf("type IntInput")).matchAll(new RegExp(`id:\\s*${STR},\\s*title:\\s*${STR},\\s*description:\\s*${STR}`, "g"))].map((m) => ({ id: unq(m[1]), title: unq(m[2]), description: unq(m[3]) }));
const defs = source
  .slice(source.indexOf("export const REGISTRY"))
  .split(/\n {2}(?:int|bool|string|choice)Setting\(\{/)
  .slice(1)
  .map((block) => {
    const get = (name: string): string => unq(block.match(new RegExp(`\\n {4}${name}:\\s*${STR}`))?.[1]);
    const labels = block.match(/optionLabels:\s*\{([^}]*)\}/)?.[1];
    return {
      key: get("key"),
      label: get("label"),
      description: get("description"),
      optionLabels: labels ? Object.fromEntries([...labels.matchAll(new RegExp(`(\\w+):\\s*${STR}`, "g"))].map((m) => [m[1] as string, unq(m[2])])) : undefined,
    };
  });

describe("Texte der Einstellungen in beiden Sprachen", () => {
  const de = getCatalog("de");
  const en = getCatalog("en");

  it("liest das Register des Servers (Plausibilität des Regex)", () => {
    expect(defs.length).toBeGreaterThanOrEqual(16);
    expect(defs.map((d) => d.key)).toContain("agent.timeoutMs");
    expect(sections.length).toBeGreaterThanOrEqual(9);
    for (const d of defs) expect([d.key, d.label, d.description].every((x) => x !== "")).toBe(true);
  });

  it("Schlüssel: Punkte der Kennung werden zu _", () => {
    expect(settingMessageKey("agent.timeoutMs", "label")).toBe("settings.agent_timeoutMs.label");
    expect(groupMessageKey("worker", "title")).toBe("settings.group.worker.title");
  });

  it("jede Einstellung und jeder Abschnitt hat Texte in Deutsch und Englisch (Deutsch gleich dem Servertext); alle fehlenden Schlüssel auf einmal", () => {
    expect(defs.length, "Register nicht gelesen").toBeGreaterThan(0);
    expect(sections.length, "Abschnitte nicht gelesen").toBeGreaterThan(0);
    const missing = missingSettingKeys(defs, sections, { de, en });
    expect(missing, formatMissing(missing)).toEqual([]);
  });

  it("Platzhalter stimmen in beiden Sprachen überein, Englisch ist übersetzt", () => {
    for (const key of Object.keys(de).filter((k) => k.startsWith("settings.") || k.startsWith("plugins.") || k.startsWith("workers."))) {
      const names = (text: string | undefined) => [...(text ?? "").matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
      expect(names(en[key]), key).toEqual(names(de[key]));
    }
    expect(tEn("settings.agent_timeoutMs.label")).not.toBe(tDe("settings.agent_timeoutMs.label"));
  });

  it("Rückfall auf den Servertext, wenn der Schlüssel fehlt (neue Einstellung, neuer Abschnitt)", () => {
    const def: SettingDef = { key: "neu.einstellung", scope: "project", type: "bool", default: false, label: "Neu vom Server", description: "Text des Servers", section: "neu" };
    for (const t of [tDe, tEn]) {
      expect(fieldFromDef(def, t)).toMatchObject({ label: "Neu vom Server", description: "Text des Servers" });
      const view = { registry: [def], sections: [{ id: "neu", title: "Neuer Abschnitt", description: "Beschreibung des Servers" }] };
      expect(sectionsFor(view, "project", t)[0]).toMatchObject({ title: "Neuer Abschnitt", description: "Beschreibung des Servers" });
    }
  });

  it("Auswahl: Optionsbeschriftung aus dem Katalog, sonst der Servertext", () => {
    const def: SettingDef = { key: "secrets.patterns", scope: "project", type: "choice", options: ["off", "warn", "other"], optionLabels: { other: "Sonstiges" }, default: "off", label: "x", description: "y", section: "security" };
    const field = fieldFromDef(def, tEn);
    expect(field.type === "choice" && field.options.map((o) => o.label)).toEqual(["not set (default)", "Off", "Warn", "Sonstiges"]);
  });
});

describe("Prompts je Rolle (Entscheidung 0029, Baustein A): Texte in beiden Sprachen", () => {
  const roles = ["planner", "plan-critic", "implementer", "reviewer"];

  it("Register: vier Einträge mit mehrzeiligem Text im Abschnitt prompts, Abschnitt hat Titel und Beschreibung", () => {
    expect(defs.filter((d) => d.key.startsWith("prompts.")).map((d) => d.key).sort()).toEqual(roles.map((r) => `prompts.${r}`).sort());
    expect(sections.find((s) => s.id === "prompts")?.title).toBe("Prompts");
  });

  it("Schlüssel der Anzeige (Zähler, Abschnitt) sind in beiden Sprachen da", () => {
    for (const t of [tDe, tEn]) {
      expect(t("settings.charCount", { count: 3, max: 8000 })).toContain("8000");
      expect(t(groupMessageKey("prompts", "title"))).toBe("Prompts");
    }
  });
});

describe("ci.allowChanges: Anleitung in der Beschreibung", () => {
  it("de und en nennen Environment-Secrets, Protected Variables und docs/betrieb.md", () => {
    const server = defs.find((d) => d.key === "ci.allowChanges")?.description ?? "";
    expect(server).toContain("docs/betrieb.md, Abschnitt 6g");
    for (const locale of ["de", "en"] as const) {
      const text = getCatalog(locale)[settingMessageKey("ci.allowChanges", "description")] ?? "";
      expect(text).toMatch(/Environment|environment/);
      expect(text).toMatch(/Protected Variables|protected variables/);
      expect(text).toContain("docs/betrieb.md");
    }
  });
});
