import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, ProjectScope, useCan, type CurrentUser } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { TaskControls } from "@/components/task-controls";
import { can, requiredRole, type Action } from "@/lib/permissions";

// Die Server-Action braucht Next; für die Darstellung der Knöpfe genügt ein Stub.
vi.mock("@/app/actions", () => ({ taskControlAction: async () => undefined }));

const ACTIONS: Action[] = ["createTask", "decidePlan", "ignoreDependency", "cancelTask", "retryTask", "startTask", "pauseTask", "archiveTask", "requestChanges", "manageProjects", "configurePlugins", "saveSettings", "checkNetwork", "deletePatch", "manageUsers", "transferData", "viewSystem"];

describe("can(): liest nur die Antwort von /api/me", () => {
  it("erlaubt nur, was actions mit true meldet", () => {
    const me = { actions: { createTask: true, manageUsers: false } };
    expect(can(me, "createTask")).toBe(true);
    expect(can(me, "manageUsers")).toBe(false);
  });

  it("ohne Antwort, ohne actions oder mit fehlendem Eintrag ist nichts erlaubt", () => {
    for (const action of ACTIONS) {
      expect(can(undefined, action)).toBe(false);
      expect(can({}, action)).toBe(false);
      expect(can({ actions: {} }, action)).toBe(false);
    }
  });

  it("eine Rolle allein erlaubt nichts (keine eigene Tabelle)", () => {
    expect(can({ role: "admin" } as never, "manageProjects")).toBe(false);
  });
});

describe("requiredRole()", () => {
  it("liest requiredRoles, Rückfall admin", () => {
    expect(requiredRole({ requiredRoles: { createTask: "member" } }, "createTask")).toBe("member");
    expect(requiredRole({ requiredRoles: {} }, "manageUsers")).toBe("admin");
    expect(requiredRole(undefined, "createTask")).toBe("admin");
  });
});

const render = (user: CurrentUser, child: ReactElement): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale: "de", catalog: catalogWithFallback("de"), timeZone: "UTC", children: createElement(CurrentUserProvider, { user, children: child }) }));

describe("NoPermission nutzt nur den Kontext", () => {
  it("zeigt die nötige Rolle aus requiredRoles", () => {
    const html = render({ requiredRoles: { createTask: "member" } }, createElement(NoPermission, { action: "createTask", what: "das Senden" }));
    expect(html).toContain("Mitglied");
    expect(html).toContain("no-permission");
  });

  it("ohne Antwort steht „Admin“ im Hinweis, auch bei Rolle admin im Kontext", () => {
    const html = render({ role: "admin" }, createElement(NoPermission, { action: "createTask", what: "das Senden" }));
    expect(html).toContain("Admin");
  });
});

describe("useCan liest actions aus dem Kontext", () => {
  const Probe = ({ action }: { action: Action }): ReactElement => createElement("span", null, useCan(action) ? "ja" : "nein");
  it("true nur bei actions[action] === true; ohne Provider nichts", () => {
    const user: CurrentUser = { role: "viewer", actions: { decidePlan: true, startTask: false } };
    expect(render(user, createElement(Probe, { action: "decidePlan" }))).toContain("ja");
    expect(render(user, createElement(Probe, { action: "startTask" }))).toContain("nein");
    expect(render(user, createElement(Probe, { action: "cancelTask" }))).toContain("nein");
    expect(renderToStaticMarkup(createElement(Probe, { action: "decidePlan" }))).toContain("nein");
  });
});

describe("TaskControls: Neustart", () => {
  const member: CurrentUser = { role: "member", actions: { retryTask: true, cancelTask: true } };
  const controls = (status: string): string => render(member, createElement(TaskControls, { taskId: "t1", status }));

  it("bei cancelled: „Wieder öffnen“ mit derselben Aktion retry, ohne Abbrechen", () => {
    const html = controls("cancelled");
    expect(html).toContain("retry-task");
    expect(html).toContain("Wieder öffnen");
    expect(html).toContain('value="retry"');
    expect(html).not.toContain("cancel-task");
  });

  it("bei failed bleibt es „Erneut versuchen“", () => {
    const html = controls("failed");
    expect(html).toContain("Erneut versuchen");
    expect(html).not.toContain("Wieder öffnen");
  });

  it("bei done und ohne Recht gibt es keinen Knopf", () => {
    expect(controls("done")).not.toContain("retry-task");
    expect(render({ role: "viewer", actions: {} }, createElement(TaskControls, { taskId: "t1", status: "cancelled" }))).not.toContain("retry-task");
  });
});

describe("can()/useCan mit Projekt (Entscheidung 0038)", () => {
  const me = {
    actions: { createTask: true, decidePlan: false, manageUsers: true },
    projects: {
      p1: { role: "maintainer" as const, rights: [], actions: { createTask: true, decidePlan: true, manageUsers: false } },
      p2: { role: "viewer" as const, rights: [], actions: { createTask: false, decidePlan: false } },
    },
  };

  it("mit Projekt zählt projects[id].actions, nicht die globalen", () => {
    expect(can(me, "decidePlan", "p1")).toBe(true);
    expect(can(me, "decidePlan")).toBe(false);
    expect(can(me, "createTask", "p2")).toBe(false);
    expect(can(me, "createTask")).toBe(true);
  });

  it("ein fehlendes Projekt (kein Zugang) erlaubt nichts", () => {
    expect(can(me, "createTask", "p3")).toBe(false);
    expect(can({ actions: me.actions }, "createTask", "p1")).toBe(false);
  });

  it("globale Aktionen bleiben global, auch mit Projekt", () => {
    expect(can(me, "manageUsers", "p1")).toBe(true);
    expect(can(me, "manageUsers", "p3")).toBe(true);
  });

  it("ohne Antwort ist auch mit Projekt nichts erlaubt", () => {
    for (const action of ACTIONS) expect(can(undefined, action, "p1")).toBe(false);
  });

  const Probe = ({ action, projectId }: { action: Action; projectId?: string }): ReactElement => createElement("span", null, useCan(action, projectId) ? "ja" : "nein");
  it("useCan: explizite Projekt-ID und ProjectScope", () => {
    expect(render(me, createElement(Probe, { action: "decidePlan", projectId: "p1" }))).toContain("ja");
    expect(render(me, createElement(Probe, { action: "decidePlan" }))).toContain("nein");
    expect(render(me, createElement(ProjectScope, { projectId: "p1", children: createElement(Probe, { action: "decidePlan" }) }))).toContain("ja");
    expect(render(me, createElement(ProjectScope, { projectId: "p2", children: createElement(Probe, { action: "createTask" }) }))).toContain("nein");
    // ausdrücklich gewähltes Projekt geht vor dem Scope
    expect(render(me, createElement(ProjectScope, { projectId: "p2", children: createElement(Probe, { action: "decidePlan", projectId: "p1" }) }))).toContain("ja");
  });
});

describe("configureMcp ist eine globale Admin-Aktion", () => {
  it("gilt auch mit Projekt-ID nach den globalen Rechten, nicht nach der Projektrolle", () => {
    const admin = { actions: { configureMcp: true }, projects: { p1: { role: "maintainer" as const, rights: [], actions: {} } } };
    expect(can(admin, "configureMcp", "p1")).toBe(true);
    const maintainer = { actions: {}, projects: { p1: { role: "maintainer" as const, rights: [], actions: { configureMcp: true } } } };
    expect(can(maintainer, "configureMcp", "p1")).toBe(false);
  });
});

describe("configureAgentSecrets ist eine globale Admin-Aktion", () => {
  it("gilt auch mit Projekt-ID nach den globalen Rechten, nicht nach der Projektrolle", () => {
    const admin = { actions: { configureAgentSecrets: true }, projects: { p1: { role: "maintainer" as const, rights: [], actions: {} } } };
    expect(can(admin, "configureAgentSecrets", "p1")).toBe(true);
    const maintainer = { actions: {}, projects: { p1: { role: "maintainer" as const, rights: [], actions: { configureAgentSecrets: true } } } };
    expect(can(maintainer, "configureAgentSecrets", "p1")).toBe(false);
    expect(can(undefined, "configureAgentSecrets")).toBe(false);
  });
});
