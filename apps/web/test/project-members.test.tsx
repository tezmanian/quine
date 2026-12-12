// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, ProjectScope, type CurrentUser } from "@/components/current-user";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { MemberHistoryEntry, MemberView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const actions = vi.hoisted(() => ({
  setMemberRoleAction: vi.fn(async (_prev: unknown, form: FormData) => ({ ok: true as const, message: `gesetzt ${String(form.get("userId"))}=${String(form.get("role"))}` })),
  removeMemberAction: vi.fn(async (_prev: unknown, form: FormData) => ({ ok: true as const, message: `entfernt ${String(form.get("userId"))}` })),
  ackRoleMigrationAction: vi.fn(async () => ({ ok: true as const, message: "quittiert" })),
}));
vi.mock("@/app/actions", () => actions);

const { ProjectMembers } = await import("@/components/project-members");
const { RoleMigrationNotice } = await import("@/components/role-migration-notice");

const members: MemberView[] = [
  { userId: "u1", displayName: "Anna", disabled: false, globalRole: "member", projectRole: "viewer", effectiveRole: "viewer" },
  { userId: "u2", displayName: "Boris", disabled: true, globalRole: "viewer", projectRole: null, effectiveRole: "viewer" },
  { userId: "u3", displayName: "Chef", disabled: false, globalRole: "admin", projectRole: null, effectiveRole: "admin" },
];
const history: MemberHistoryEntry[] = [{ userId: "u1", userName: "Anna", from: null, to: "viewer", by: "Chef", byId: "u3", at: "2026-12-11T10:00:00.000Z" }];

const maintainer: CurrentUser = { id: "u9", role: "member", actions: {}, projects: { p1: { role: "maintainer", rights: [], actions: { manageMembers: true } } } };

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  Object.values(actions).forEach((f) => f.mockClear());
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const show = async (user: CurrentUser, el: ReactElement): Promise<void> => {
  await act(async () => {
    root.render(createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), timeZone: "UTC", children: createElement(CurrentUserProvider, { user, children: createElement(ProjectScope, { projectId: "p1", children: el }) }) }));
  });
};
const click = async (el: Element | null): Promise<void> => {
  expect(el).not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
  });
};

describe("ProjectMembers", () => {
  it("rendert eine Zeile je Benutzer, Admins ohne Auswahl, und den Verlauf", async () => {
    await show(maintainer, createElement(ProjectMembers, { projectId: "p1", members, history }));
    expect(host.querySelectorAll('[data-testid^="member-row-"]')).toHaveLength(3);
    expect(host.querySelector('[data-testid="member-row-Chef"] select')).toBeNull();
    expect(host.querySelector('[data-testid="member-row-Chef"]')?.textContent).toContain("überall Admin");
    expect(host.querySelector('[data-testid="member-row-Boris"]')?.textContent).toContain("gesperrt");
    expect(host.querySelector('[data-testid="members-history"]')?.textContent).toContain("Chef");
    // Obergrenze: Maintainer sehen keine Rolle „Admin“ in der Auswahl
    const labels = [...host.querySelectorAll('[data-testid="member-row-Anna"] option')].map((o) => o.textContent);
    expect(labels).toEqual(["Standard (globale Rolle)", "Kein Zugang", "Betrachter", "Mitglied", "Maintainer"]);
    expect(host.querySelector('[data-testid="members-ceiling"]')).not.toBeNull();
  });

  it("Rolle setzen ruft die Action mit Benutzer und Rolle", async () => {
    await show(maintainer, createElement(ProjectMembers, { projectId: "p1", members, history }));
    const select = host.querySelector('[data-testid="member-row-Boris"] select') as HTMLSelectElement;
    await act(async () => {
      select.value = "maintainer";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(host.querySelector('[data-testid="member-row-Boris"] [data-testid="member-save"]'));
    expect(actions.setMemberRoleAction).toHaveBeenCalledTimes(1);
    const form = actions.setMemberRoleAction.mock.calls[0]![1];
    expect([form.get("projectId"), form.get("userId"), form.get("role")]).toEqual(["p1", "u2", "maintainer"]);
    expect(host.textContent).toContain("gesetzt u2=maintainer");
  });

  it("Entfernen gibt es nur mit Projektrolle und ruft die Remove-Action", async () => {
    await show(maintainer, createElement(ProjectMembers, { projectId: "p1", members, history }));
    expect(host.querySelector('[data-testid="member-row-Boris"] [data-testid="member-remove"]')).toBeNull();
    await click(host.querySelector('[data-testid="member-row-Anna"] [data-testid="member-remove"]'));
    expect(actions.removeMemberAction).toHaveBeenCalledTimes(1);
    expect(actions.removeMemberAction.mock.calls[0]![1].get("userId")).toBe("u1");
    expect(actions.setMemberRoleAction).not.toHaveBeenCalled();
  });

  it("Admins sehen die Rolle „Admin“ in der Auswahl", async () => {
    const admin: CurrentUser = { role: "admin", projects: { p1: { role: "admin", rights: [], actions: { manageMembers: true } } } };
    await show(admin, createElement(ProjectMembers, { projectId: "p1", members, history }));
    const labels = [...host.querySelectorAll('[data-testid="member-row-Anna"] option')].map((o) => o.textContent);
    expect(labels).toContain("Admin");
    expect(host.querySelector('[data-testid="members-ceiling"]')).toBeNull();
  });

  it("ohne Recht im Projekt nur der Hinweis", async () => {
    const member: CurrentUser = { role: "member", actions: { manageMembers: true }, projects: { p1: { role: "member", rights: [], actions: {} } } };
    await show(member, createElement(ProjectMembers, { projectId: "p1", members, history }));
    expect(host.querySelector('[data-testid="no-permission"]')).not.toBeNull();
    expect(host.querySelector('[data-testid="members-table"]')).toBeNull();
  });

  it("Verlauf nicht ladbar und leer", async () => {
    await show(maintainer, createElement(ProjectMembers, { projectId: "p1", members, history: undefined }));
    expect(host.querySelector('[data-testid="members-history"]')?.textContent).toContain("konnte nicht geladen");
    await show(maintainer, createElement(ProjectMembers, { projectId: "p1", members, history: [] }));
    expect(host.querySelector('[data-testid="members-history"]')?.textContent).toContain("Noch keine Änderungen");
  });
});

describe("RoleMigrationNotice", () => {
  it("ohne Flag nichts", async () => {
    await show({}, createElement(RoleMigrationNotice, { show: false }));
    expect(host.querySelector('[data-testid="role-migration-notice"]')).toBeNull();
  });
  it("mit Flag: Text, Link zur Benutzerverwaltung, „Geprüft“ quittiert", async () => {
    await show({}, createElement(RoleMigrationNotice, { show: true }));
    expect(host.querySelector('[data-testid="role-migration-notice"]')?.textContent).toContain("Maintainer");
    expect(host.querySelector('[data-testid="role-migration-link"]')?.getAttribute("href")).toBe("/admin/users");
    await click(host.querySelector('[data-testid="role-migration-ack"]'));
    expect(actions.ackRoleMigrationAction).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("quittiert");
  });
});
