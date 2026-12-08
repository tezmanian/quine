import { describe, expect, it } from "vitest";
import { ALL_PROJECTS_LABEL, projectHref, projectLabel, projectQuery, selectedProjectId } from "@/lib/project-select";

const projects = [
  { id: "p1", name: "Alpha" },
  { id: "p 2&x", name: "Beta" },
];

describe("Projektauswahl", () => {
  it("liest ?project", () => {
    expect(selectedProjectId(new URLSearchParams("project=p1"), projects)).toBe("p1");
  });

  it("fehlende, leere oder unbekannte ID heißt Alle Projekte", () => {
    expect(selectedProjectId(new URLSearchParams(""), projects)).toBeUndefined();
    expect(selectedProjectId(new URLSearchParams("project="), projects)).toBeUndefined();
    expect(selectedProjectId(new URLSearchParams("project=nope"), projects)).toBeUndefined();
  });

  it("setzt den Parameter und behält andere", () => {
    expect(projectQuery("tab=a", "p1")).toBe("tab=a&project=p1");
    expect(projectQuery("project=p1&tab=a", "p1")).toBe("project=p1&tab=a");
    expect(projectQuery(new URLSearchParams("project=old"), "p1")).toBe("project=p1");
  });

  it("Alle Projekte entfernt den Parameter", () => {
    expect(projectQuery("project=p1&tab=a", undefined)).toBe("tab=a");
    expect(projectHref("/", "project=p1", undefined)).toBe("/");
    expect(projectHref("/", "", "p1")).toBe("/?project=p1");
  });

  it("kodiert Sonderzeichen", () => {
    expect(projectHref("/", "", "p 2&x")).toBe("/?project=p+2%26x");
    expect(selectedProjectId(new URLSearchParams(projectQuery("", "p 2&x")), projects)).toBe("p 2&x");
  });

  it("Anzeige-Text", () => {
    expect(projectLabel(projects, "p1")).toBe("Alpha");
    expect(projectLabel(projects, undefined)).toBe(ALL_PROJECTS_LABEL);
    expect(projectLabel(projects, "nope")).toBe(ALL_PROJECTS_LABEL);
  });
});
