// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, ProjectScope, type CurrentUser } from "@/components/current-user";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { PrGroupMember, ProjectRepo } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const actions = vi.hoisted(() => ({
  saveReposAction: vi.fn(async (_prev: unknown, _form: FormData) => ({ ok: true as const, message: "Repos gespeichert." })),
  checkReposAction: vi.fn(async (_prev: unknown, _form: FormData) => ({
    ok: false as const,
    repoChecks: [
      { id: "web", ok: true, code: "ok" as const, text: "Erreichbar" },
      { id: "api", ok: false, code: "base_missing" as const, text: "Der Branch main existiert nicht" },
    ],
  })),
}));
vi.mock("@/app/actions", () => actions);

const { ProjectRepos } = await import("@/components/project-repos");
const { PrGroup } = await import("@/components/pr-group");

const main = { id: "web", repoUrl: "https://example.test/acme/web.git", scmPlugin: "@quine/plugin-scm-github" };
const repo = (id: string, order: number): ProjectRepo => ({ id, repoUrl: `https://example.test/acme/${id}.git`, scmPlugin: main.scmPlugin, base: "", description: "", setupCommand: "", checks: { command: "" }, mergeOrder: order });
const admin: CurrentUser = { id: "u1", role: "admin", actions: {}, projects: { p1: { role: "admin", rights: [], actions: { manageRepos: true } } } };
const viewer: CurrentUser = { id: "u2", role: "viewer", actions: {}, projects: { p1: { role: "viewer", rights: [], actions: {} } } };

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

const show = async (user: CurrentUser, el: ReactElement, locale: "de" | "en" = "de"): Promise<void> => {
  await act(async () => {
    root.render(createElement(I18nProvider, { locale, catalog: getCatalog(locale), timeZone: "UTC", children: createElement(CurrentUserProvider, { user, children: createElement(ProjectScope, { projectId: "p1", children: el }) }) }));
  });
};
const click = async (el: Element | null): Promise<void> => {
  expect(el).not.toBeNull();
  await act(async () => {
    (el as HTMLElement).click();
  });
};
const type = async (el: Element | null, value: string): Promise<void> => {
  const input = el as HTMLInputElement;
  await act(async () => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const q = (id: string): Element | null => host.querySelector(`[data-testid="${id}"]`);

describe("ProjectRepos", () => {
  it("zeigt das Haupt-Repo nur an und die weiteren Repos als Liste mit Reihenfolge", async () => {
    await show(admin, createElement(ProjectRepos, { projectId: "p1", main, repos: [repo("api", 1), repo("docs", 2)] }));
    expect(q("repos-main")?.textContent).toContain("https://example.test/acme/web.git");
    expect(q("repos-main")?.querySelector("input")).toBeNull();
    expect((q("repo-id-0") as HTMLInputElement).value).toBe("api");
    expect((q("repo-id-1") as HTMLInputElement).value).toBe("docs");
    expect(q("repos-order-note")?.textContent).toContain("laufende");
    expect(q("repos-problems")).toBeNull();
  });

  it("Reihenfolge ändern, hinzufügen, Speichern schickt die Liste mit neu nummerierter Reihenfolge", async () => {
    await show(admin, createElement(ProjectRepos, { projectId: "p1", main, repos: [repo("api", 1), repo("docs", 2)] }));
    await click(q("repo-down-0"));
    expect((q("repo-id-0") as HTMLInputElement).value).toBe("docs");
    await click(q("repo-add"));
    expect(q("repo-row-2")).not.toBeNull();
    // leeres neues Repo: Probleme angezeigt, Speichern gesperrt
    expect(q("repos-problems")).not.toBeNull();
    expect((q("repos-save") as HTMLButtonElement).disabled).toBe(true);
    await type(q("repo-id-2"), "shared");
    await type(q("repo-repoUrl-2"), "https://example.test/acme/shared.git");
    expect(q("repos-problems")).toBeNull();
    await click(q("repos-save"));
    expect(actions.saveReposAction).toHaveBeenCalledTimes(1);
    const form = actions.saveReposAction.mock.calls[0]![1];
    expect(form.get("projectId")).toBe("p1");
    const sent = JSON.parse(String(form.get("repos"))) as ProjectRepo[];
    expect(sent.map((r) => `${r.id}:${r.mergeOrder}`)).toEqual(["docs:1", "api:2", "shared:3"]);
    expect(host.textContent).toContain("Repos gespeichert.");
  });

  it("Entfernen nimmt die Zeile heraus", async () => {
    await show(admin, createElement(ProjectRepos, { projectId: "p1", main, repos: [repo("api", 1)] }));
    await click(q("repo-remove-0"));
    expect(q("repo-row-0")).toBeNull();
    expect(q("repos-empty")).not.toBeNull();
  });

  it("Verbindungstest zeigt das Ergebnis je Repo", async () => {
    await show(admin, createElement(ProjectRepos, { projectId: "p1", main, repos: [repo("api", 1)] }));
    await click(q("repos-check"));
    expect(actions.checkReposAction).toHaveBeenCalledTimes(1);
    expect(actions.checkReposAction.mock.calls[0]![1].get("projectId")).toBe("p1");
    expect(q("repo-check-web")?.getAttribute("data-ok")).toBe("true");
    expect(q("repo-check-api")?.getAttribute("data-ok")).toBe("false");
    expect(q("repo-check-api")?.textContent).toContain("Basis-Branch fehlt");
  });

  it("ohne Recht nur der Hinweis, kein Formular", async () => {
    await show(viewer, createElement(ProjectRepos, { projectId: "p1", main, repos: [repo("api", 1)] }));
    expect(q("no-permission")).not.toBeNull();
    expect(q("repos-save")).toBeNull();
    expect(q("repo-id-0")).toBeNull();
  });
});

describe("PrGroup", () => {
  const group: PrGroupMember[] = [
    { repo: "api", number: 2, url: "https://example.test/acme/api/pull/2", mergeOrder: 1, ci: "failed", review: "pending" },
    { repo: "web", number: 1, url: "https://example.test/acme/web/pull/1", mergeOrder: 0, main: true, ci: "passed", review: "done", merged: true },
    { repo: "docs", number: 3, url: "javascript:alert(1)", mergeOrder: 2 },
  ];

  it("zeigt je PR Repo, Link, CI, Review und Merge in der Reihenfolge des Merges", async () => {
    await show(admin, createElement(PrGroup, { group, status: "merging" }));
    const rows = [...host.querySelectorAll('[data-testid^="pr-group-row-"]')].map((r) => r.getAttribute("data-testid"));
    expect(rows).toEqual(["pr-group-row-web", "pr-group-row-api", "pr-group-row-docs"]);
    expect(q("pr-group-ci-web")?.getAttribute("data-value")).toBe("passed");
    expect(q("pr-group-ci-api")?.getAttribute("data-value")).toBe("failed");
    expect(q("pr-group-ci-docs")?.getAttribute("data-value")).toBe("unknown");
    expect(q("pr-group-review-docs")?.textContent).toBe("–");
    expect(q("pr-group-merge-web")?.getAttribute("data-value")).toBe("yes");
    expect(q("pr-group-status")?.textContent).toBe("Wird gemergt");
    expect(host.querySelector('a[href="https://example.test/acme/api/pull/2"]')?.textContent).toBe("#2");
    // unsichere Adresse: kein Link
    expect(host.querySelector('a[href^="javascript"]')).toBeNull();
    expect(host.textContent).toContain("Unbekannt");
  });

  it("bei stopped steht der Grund", async () => {
    await show(admin, createElement(PrGroup, { group, status: "stopped", reason: "api: CI rot" }));
    expect(q("pr-group-reason")?.textContent).toContain("api: CI rot");
  });

  it("ohne Gruppe nichts (Ein-Repo-Aufgabe, älterer Server)", async () => {
    await show(admin, createElement(PrGroup, { group: undefined }));
    expect(q("pr-group")).toBeNull();
  });
});
