import { describe, expect, it } from "vitest";
import { canEditMember, grantCeiling, isLockedMember, isProjectRoleName, memberHistoryLine, roleOptions } from "@/lib/members";
import type { MemberHistoryEntry } from "@/lib/types";
import { ctxDe, ctxEn } from "./helpers/i18n";

describe("roleOptions(): Rollen zur Auswahl je Akteur", () => {
  it("Maintainer vergibt höchstens maintainer, nie admin", () => {
    expect(roleOptions("maintainer")).toEqual(["none", "viewer", "member", "maintainer"]);
    expect(grantCeiling("maintainer")).toBe("maintainer");
  });
  it("Admin vergibt alle Rollen", () => {
    expect(roleOptions("admin")).toEqual(["none", "viewer", "member", "maintainer", "admin"]);
  });
  it("ohne bekannte Rolle gilt die Grenze des Maintainers (der Server prüft trotzdem)", () => {
    expect(roleOptions(undefined)).toEqual(["none", "viewer", "member", "maintainer"]);
  });
});

describe("Zeilen sperren", () => {
  it("Admins sind gesperrt", () => {
    expect(isLockedMember({ globalRole: "admin" })).toBe(true);
    expect(canEditMember("admin", { globalRole: "admin", projectRole: null })).toBe(false);
  });
  it("ein Maintainer ändert keine Zeile mit Projektrolle admin, ein Admin schon", () => {
    expect(canEditMember("maintainer", { globalRole: "member", projectRole: "admin" })).toBe(false);
    expect(canEditMember("admin", { globalRole: "member", projectRole: "admin" })).toBe(true);
    expect(canEditMember("maintainer", { globalRole: "member", projectRole: null })).toBe(true);
    expect(canEditMember("maintainer", { globalRole: "viewer", projectRole: "none" })).toBe(true);
  });
  it("isProjectRoleName", () => {
    expect(isProjectRoleName("none")).toBe(true);
    expect(isProjectRoleName("root")).toBe(false);
    expect(isProjectRoleName(undefined)).toBe(false);
  });
});

describe("memberHistoryLine()", () => {
  const entry: MemberHistoryEntry = { userId: "u1", userName: "Anna", from: null, to: "maintainer", by: "Bernd", byId: "u2", at: "2026-12-11T10:00:00.000Z" };
  it("von Standard zu Maintainer", () => {
    const line = memberHistoryLine(entry, ctxDe);
    expect(line).toContain("Bernd");
    expect(line).toContain("Anna");
    expect(line).toContain("„Standard“");
    expect(line).toContain("„Maintainer“");
  });
  it("Entfernen: nach „Standard“, englisch", () => {
    const line = memberHistoryLine({ ...entry, from: "viewer", to: null }, ctxEn);
    expect(line).toContain("“Viewer”");
    expect(line).toContain("“default”");
  });
});
