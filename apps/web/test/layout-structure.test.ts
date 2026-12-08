import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string): string => readFileSync(resolve(import.meta.dirname, "../src/app", p), "utf8");

describe("Layouts", () => {
  it("das Wurzel-Layout lädt keine Benutzer-, Projekt- oder Worker-Daten (/login bleibt ohne Daten)", () => {
    const root = read("layout.tsx");
    for (const word of ["currentUser", "listProjects", "getSettings", "usePathname", "EventsProvider", "AppSidebar"]) expect(root).not.toContain(word);
  });

  it("der Rahmen mit Seitenleiste liegt in (app), /login nicht", () => {
    const app = read("(app)/layout.tsx");
    expect(app).toContain("currentUser");
    expect(app).toContain("AppSidebar");
    expect(() => read("login/layout.tsx")).toThrow();
  });
});
