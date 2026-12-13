import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { catalogWithFallback } from "@/i18n/messages";
import { CurrentUserProvider, type CurrentUser } from "@/components/current-user";
import type { FollowUpView } from "@/lib/types";

const followUpAction = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: vi.fn(), headers: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("@/lib/api", () => ({ followUpAction: (...args: unknown[]) => followUpAction(...args) }));

const { followUpAction: actionOf } = await import("@/app/actions");
const { FollowUpCard } = await import("@/components/follow-up-card");

const render = (locale: "de" | "en", user: CurrentUser, child: ReactElement): string =>
  renderToStaticMarkup(createElement(I18nProvider, { locale, catalog: catalogWithFallback(locale), children: createElement(CurrentUserProvider, { user, children: child }) }));
const can: CurrentUser = { actions: { decidePlan: true } };
const cannot: CurrentUser = { actions: { decidePlan: false } };
const view: FollowUpView = {
  taskId: "t1",
  status: "draft",
  title: "Offene Review-Befunde zu <b>X</b>",
  body: "x",
  findings: [{ severity: "minor", file: "src/a.ts", line: 3, reason: "Grund <script>x</script>" }],
  canDecide: true,
};
const form = (values: Record<string, string>): FormData => {
  const f = new FormData();
  for (const [k, v] of Object.entries(values)) f.set(k, v);
  return f;
};

describe("FollowUpCard", () => {
  it("Entwurf: Titel, Befundliste und Knöpfe für Berechtigte; Fremdtext als reiner Text", () => {
    const html = render("de", can, createElement(FollowUpCard, { taskId: "t1", view }));
    expect(html).toContain("Folge-Ticket vorschlagen");
    expect(html).toContain("src/a.ts:3");
    expect(html).toContain("follow-up-create");
    expect(html).toContain("follow-up-dismiss");
    expect(html).not.toContain("<b>X</b>");
    expect(html).not.toContain("Grund <script>");
  });
  it("ohne Recht oder canDecide=false: keine Knöpfe", () => {
    expect(render("en", cannot, createElement(FollowUpCard, { taskId: "t1", view }))).not.toContain("follow-up-create");
    expect(render("en", can, createElement(FollowUpCard, { taskId: "t1", view: { ...view, canDecide: false } }))).not.toContain("follow-up-create");
  });
  it("angelegt: Link auf das Ticket, nur bei http(s)", () => {
    const created: FollowUpView = { ...view, status: "created", ticket: { externalId: "a/b#5", url: "https://github.com/a/b/issues/5" } };
    const html = render("en", can, createElement(FollowUpCard, { taskId: "t1", view: created }));
    expect(html).toContain('href="https://github.com/a/b/issues/5"');
    expect(html).not.toContain("follow-up-create");
    const bad = render("en", can, createElement(FollowUpCard, { taskId: "t1", view: { ...created, ticket: { externalId: "a/b#5", url: "javascript:alert(1)" } } }));
    expect(bad).not.toContain("href=\"javascript:");
  });
  it("Aktion ruft die API und ignoriert unbekannte Aktionen", async () => {
    followUpAction.mockResolvedValue({});
    expect(await actionOf(undefined, form({ taskId: "t1", action: "create" }))).toMatchObject({ ok: true });
    expect(followUpAction).toHaveBeenCalledWith("t1", "create");
    expect(await actionOf(undefined, form({ taskId: "t1", action: "boom" }))).toMatchObject({ ok: false });
    expect(followUpAction).toHaveBeenCalledTimes(1);
  });
});
