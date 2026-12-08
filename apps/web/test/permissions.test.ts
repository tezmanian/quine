import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CurrentUserProvider, useCan, type CurrentUser } from "@/components/current-user";
import { NoPermission } from "@/components/no-permission";
import { can, requiredRole, type Action } from "@/lib/permissions";

const ACTIONS: Action[] = ["createTask", "decidePlan", "cancelTask", "retryTask", "startTask", "requestChanges", "manageProjects", "configurePlugins", "saveSettings", "deletePatch", "manageUsers", "transferData"];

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

const render = (user: CurrentUser, child: ReactElement): string => renderToStaticMarkup(createElement(CurrentUserProvider, { user, children: child }));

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
