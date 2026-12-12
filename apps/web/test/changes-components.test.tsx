// @vitest-environment jsdom
import { createElement, act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider, ProjectScope, type CurrentUser } from "@/components/current-user";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { ChangesRepo, ChangesView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const actions = vi.hoisted(() => ({
  mergeTaskAction: vi.fn(async (_prev: unknown, form: FormData) => ({ ok: true as const, message: `gemergt ${String(form.get("heads"))}` })),
  taskControlAction: vi.fn(async (_prev: unknown, form: FormData) => ({ ok: true as const, message: `angefordert ${String(form.get("comment"))}` })),
}));
vi.mock("@/app/actions", () => actions);

const { ChangesTab } = await import("@/components/changes-tab");

const repo = (over: Partial<ChangesRepo> = {}): ChangesRepo => ({
  repoId: "p1",
  repoUrl: "https://github.com/acme/widgets",
  pullRequest: { number: 7, url: "https://github.com/acme/widgets/pull/7" },
  headSha: "a".repeat(40),
  source: "scm",
  truncated: false,
  omittedFiles: 0,
  files: [
    { path: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n x\n-y\n+<img src=x onerror=alert(1)>", findings: [{ severity: "important", file: "src/a.ts", line: 2, reason: "<b>kaputt</b>", scope: "plan", stale: false }] },
    { path: "src/b.ts", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+b", findings: [], ci: "failed" },
  ],
  general: [],
  checks: [{ id: "1", name: "test", status: "completed", conclusion: "failure" }],
  review: { commit: "a".repeat(40), at: "2026-12-12T10:00:00Z", stale: false },
  ...over,
});
const view = (...repos: ChangesRepo[]): ChangesView => ({ taskId: "t1", repos });

const maintainer: CurrentUser = { id: "u1", role: "member", actions: {}, projects: { p1: { role: "maintainer", rights: [], actions: { requestChanges: true, mergePullRequest: true } } } };
const member: CurrentUser = { id: "u2", role: "member", actions: {}, projects: { p1: { role: "member", rights: [], actions: { requestChanges: true } } } };
const viewer: CurrentUser = { id: "u3", role: "viewer", actions: {}, projects: { p1: { role: "viewer", rights: [], actions: {} } } };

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
const q = (id: string): HTMLElement | null => host.querySelector(`[data-testid="${id}"]`);
const click = async (el: Element | null): Promise<void> => {
  expect(el).not.toBeNull();
  await act(async () => (el as HTMLElement).click());
};

describe("ChangesTab: Diff und Befunde", () => {
  it("Dateiliste mit Befund-Zähler und CI-Marker; wichtiger Befund steht unter seiner Zeile; nichts wird als HTML gedeutet", async () => {
    await show(viewer, createElement(ChangesTab, { view: view(repo()), status: "in-review" }));
    const files = host.querySelectorAll('[data-testid="changes-file"]');
    expect(files).toHaveLength(2);
    // Datei mit wichtigem Befund steht zuerst
    expect(files[0]?.textContent).toContain("src/a.ts");
    expect(files[1]?.querySelector('[data-testid="changes-file-ci"]')?.textContent).toBe("✗");
    const finding = q("diff-finding");
    expect(finding?.getAttribute("data-severity")).toBe("important");
    expect(finding?.textContent).toContain("wichtig");
    expect(finding?.textContent).toContain("im Plan");
    // fremder Text bleibt Text
    expect(finding?.textContent).toContain("<b>kaputt</b>");
    expect(host.querySelector("b")).toBeNull();
    expect(host.querySelector("img")).toBeNull();
    expect(q("diff-view")?.textContent).toContain("<img src=x onerror=alert(1)>");
    // Befund direkt nach der Zeile 2 der neuen Fassung
    const row = finding?.closest("tr")?.previousElementSibling;
    expect(row?.getAttribute("data-kind")).toBe("add");
  });

  it("zweite Datei wählen zeigt deren Diff", async () => {
    await show(viewer, createElement(ChangesTab, { view: view(repo()), status: "in-review" }));
    await click(host.querySelectorAll('[data-testid="changes-file"]')[1] ?? null);
    expect(q("diff-view")?.textContent).toContain("+b".slice(1));
    expect(q("diff-finding")).toBeNull();
  });

  it("gekürzter Diff, Lauf-Patch und nicht verfügbar: Hinweise mit Link zum PR", async () => {
    await show(viewer, createElement(ChangesTab, { view: view(repo({ truncated: true, omittedFiles: 3 })), status: "in-review" }));
    expect(q("changes-truncated")?.textContent).toContain("gekürzt");
    expect(q("changes-truncated")?.querySelector("a")?.getAttribute("href")).toBe("https://github.com/acme/widgets/pull/7");
    await show(viewer, createElement(ChangesTab, { view: view(repo({ source: "run-patch" })), status: "in-review" }));
    expect(q("changes-run-patch")?.textContent).toContain("Patch des letzten Laufs");
    await show(viewer, createElement(ChangesTab, { view: view(repo({ source: "unavailable", note: "no-diff", files: [] })), status: "in-review" }));
    expect(q("changes-unavailable")?.textContent).toContain("nicht verfügbar");
  });

  it("Gruppe: ein Abschnitt je Repo, ein PR-Link je Repo", async () => {
    await show(viewer, createElement(ChangesTab, { view: view(repo(), repo({ repoId: "api", pullRequest: { number: 9, url: "https://github.com/acme/api/pull/9" } })), status: "in-review" }));
    expect(host.querySelectorAll('[data-testid="changes-repo"]')).toHaveLength(2);
    expect(host.querySelectorAll('[data-testid="changes-pr-link"]')).toHaveLength(2);
  });

  it("ohne PR: Hinweis", async () => {
    await show(viewer, createElement(ChangesTab, { view: view(), status: "in-review" }));
    expect(q("changes-empty")).not.toBeNull();
  });
});

describe("ChangesTab: Aktionen je Recht", () => {
  it("Betrachter: nur der PR-Link", async () => {
    await show(viewer, createElement(ChangesTab, { view: view(repo()), status: "in-review" }));
    expect(q("changes-pr-link")).not.toBeNull();
    expect(q("changes-request-form")).toBeNull();
    expect(q("changes-merge-form")).toBeNull();
  });
  it("Mitglied: Änderungen anfordern, aber nicht Mergen", async () => {
    await show(member, createElement(ChangesTab, { view: view(repo()), status: "in-review" }));
    expect(q("changes-request-form")).not.toBeNull();
    expect(q("changes-merge-form")).toBeNull();
  });
  it("Maintainer: Mergen erst nach Bestätigung, mit den gesehenen Köpfen", async () => {
    await show(maintainer, createElement(ChangesTab, { view: view(repo()), status: "in-review" }));
    expect(q("changes-merge-confirm")).toBeNull();
    await click(q("changes-merge"));
    expect(actions.mergeTaskAction).not.toHaveBeenCalled();
    await click(q("changes-merge-confirm"));
    expect(actions.mergeTaskAction).toHaveBeenCalledTimes(1);
    const form = actions.mergeTaskAction.mock.calls[0]?.[1] as FormData;
    expect(form.get("taskId")).toBe("t1");
    expect(JSON.parse(String(form.get("heads")))).toEqual({ p1: "a".repeat(40) });
    expect(q("form-ok")?.textContent).toContain("gemergt");
  });
  it("außerhalb von in-review keine Aktionen außer dem Link", async () => {
    await show(maintainer, createElement(ChangesTab, { view: view(repo()), status: "done" }));
    expect(q("changes-request-form")).toBeNull();
    expect(q("changes-merge-form")).toBeNull();
  });
});
