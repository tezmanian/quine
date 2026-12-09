import { describe, expect, it } from "vitest";
import { NAV_ITEMS, isActive } from "@/lib/nav";

const activeFor = (path: string): string[] => NAV_ITEMS.filter((i) => isActive(i.href, path)).map((i) => i.href);

describe("Hauptmenü", () => {
  it("hat die bisherigen fünf Einträge", () => {
    expect(NAV_ITEMS.map((i) => i.label)).toEqual(["Board", "Aufgabe senden", "Projekte", "Plugins", "Einstellungen"]);
  });

  it("genau ein Eintrag ist aktiv", () => {
    expect(activeFor("/")).toEqual(["/"]);
    expect(activeFor("/chat")).toEqual(["/chat"]);
    expect(activeFor("/projects")).toEqual(["/projects"]);
    expect(activeFor("/projects/abc")).toEqual(["/projects"]);
    expect(activeFor("/plugins")).toEqual(["/plugins"]);
    expect(activeFor("/settings")).toEqual(["/settings"]);
  });

  it("die Aufgabenseite hebt das Board hervor, Verwaltung die Einstellungen", () => {
    expect(activeFor("/tasks/123")).toEqual(["/"]);
    expect(activeFor("/admin/users")).toEqual(["/settings"]);
    expect(activeFor("/admin/transfer")).toEqual(["/settings"]);
    expect(activeFor("/workers")).toEqual(["/settings"]);
  });

  it("Präfix nur an Pfadgrenzen", () => {
    expect(activeFor("/projectsx")).toEqual([]);
    expect(activeFor("/login")).toEqual([]);
  });
});
