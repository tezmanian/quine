import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SettingsNav, settingsTabs } from "@/components/settings-nav";
import { tDe, tEn } from "./helpers/i18n";
import { Tabs } from "@/components/tabs";

const html = (el: Parameters<typeof renderToStaticMarkup>[0]): string => renderToStaticMarkup(el);

describe("Tabs", () => {
  const items = [
    { id: "overview", label: "Übersicht", href: "/projects/1" },
    { id: "settings", label: "Einstellungen", href: "/projects/1?tab=settings" },
  ];

  it("rendert tablist und tabs, der aktive Reiter ist markiert und unterstrichen", () => {
    const out = html(createElement(Tabs, { items, current: "settings", label: "Projekt" }));
    expect(out).toContain('role="tablist"');
    expect(out.match(/role="tab"/g)).toHaveLength(2);
    expect(out.match(/aria-selected="true"/g)).toHaveLength(1);
    expect(out.match(/aria-selected="false"/g)).toHaveLength(1);
    expect(out).toContain('href="/projects/1?tab=settings"');
    expect(out).toMatch(/aria-selected="true"[^>]*border-primary/);
    expect(out.match(/aria-current="page"/g)).toHaveLength(1);
  });
});

describe("SettingsNav", () => {
  it("Sichtbarkeit: Benutzer nur für Admins, Import/Export nur mit transferData", () => {
    expect(settingsTabs(false, false, tDe).map((t) => t.label)).toEqual(["Allgemein"]);
    expect(settingsTabs(true, false, tDe).map((t) => t.label)).toEqual(["Allgemein", "Benutzer"]);
    expect(settingsTabs(false, true, tDe).map((t) => t.label)).toEqual(["Allgemein", "Import/Export"]);
    expect(settingsTabs(true, true, tDe).map((t) => t.label)).toEqual(["Allgemein", "Benutzer", "Import/Export"]);
  });

  it("Agenten-Standards nur mit configureAgents, zwischen Allgemein und Benutzer", () => {
    expect(settingsTabs(true, true, tDe, true).map((t) => [t.label, t.href])).toEqual([
      ["Allgemein", "/settings"],
      ["Agenten-Standards", "/admin/agents"],
      ["Benutzer", "/admin/users"],
      ["Import/Export", "/admin/transfer"],
    ]);
    expect(settingsTabs(false, false, tEn, true).map((t) => t.label)).toEqual(["General", "Agent defaults"]);
  });

  it("Geheimnisse nur mit configureMcp, nach den Skills und vor Benutzer", () => {
    expect(settingsTabs(true, false, tDe, false, false, true).map((t) => [t.label, t.href])).toEqual([
      ["Allgemein", "/settings"],
      ["Geheimnisse", "/admin/secrets"],
      ["Benutzer", "/admin/users"],
    ]);
    expect(settingsTabs(false, false, tEn, false, false, true).map((t) => t.label)).toEqual(["General", "Secrets"]);
    expect(settingsTabs(true, true, tDe).some((t) => t.id === "secrets")).toBe(false);
  });

  it("englische Beschriftung", () => {
    expect(settingsTabs(true, true, tEn).map((t) => t.label)).toEqual(["General", "Users", "Import/Export"]);
  });

  it("ohne beide Rechte keine Navigation; sonst data-testid und Links", async () => {
    expect(html(await SettingsNav({ current: "settings", showUsers: false }))).toBe("");
    const out = html(await SettingsNav({ current: "transfer", showUsers: false, showTransfer: true }));
    expect(out).toContain('data-testid="settings-nav"');
    expect(out).toContain('role="tablist"');
    expect(out).toMatch(/<a [^>]*href="\/admin\/transfer"[^>]*>Import\/Export<\/a>/);
  });
});
