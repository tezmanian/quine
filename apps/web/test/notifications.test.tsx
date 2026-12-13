// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { NOTIFICATION_EVENTS, secretNameOf, secretRef, suggestTargetId, targetBodyFromForm, testCodeKey, type NotificationTargetView } from "@/lib/notifications";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/app/actions", () => {
  const noop = async () => ({ ok: true });
  return { saveNotificationAction: noop, deleteNotificationAction: noop, testNotificationAction: noop, adoptNotificationTemplateAction: noop };
});

const { CurrentUserProvider } = await import("@/components/current-user");
const { NotificationsBoard } = await import("@/components/notifications-board");

const form = (fields: Record<string, string>) => (key: string) => fields[key];

describe("Formular → Body", () => {
  it("Webhook: Geheimnisname wird zum Verweis, Ereignisse in fester Reihenfolge, Ruhezeit", () => {
    const { body, error } = targetBodyFromForm(form({ kind: "webhook", name: " Chat ", url: "slack-url", token: "", enabled: "on", quietFrom: "22:00", quietTo: "07:00", quietTz: "Europe/Berlin" }), ["merged", "run-failed", "unbekannt"]);
    expect(error).toBeUndefined();
    expect(body).toEqual({ name: "Chat", kind: "webhook", url: "secret:slack-url", events: ["run-failed", "merged"], enabled: true, internal: false, quiet: { from: "22:00", to: "07:00", tz: "Europe/Berlin", urgent: false } });
  });
  it("ntfy und E-Mail", () => {
    expect(targetBodyFromForm(form({ kind: "ntfy", name: "N", url: "", topic: "alarm", token: "secret:tok", enabled: "on" }), []).body).toMatchObject({ topic: "alarm", token: "secret:tok", events: [] });
    expect(targetBodyFromForm(form({ kind: "email", name: "M", to: "a@x.org, b@x.org;c@x.org" }), []).body).toMatchObject({ to: ["a@x.org", "b@x.org", "c@x.org"], enabled: false });
  });
  it("Fehler: Name fehlt, Art unbekannt, Ruhezeit unvollständig", () => {
    expect(targetBodyFromForm(form({ kind: "webhook", name: " " }), []).error).toBe("nameMissing");
    expect(targetBodyFromForm(form({ kind: "sms", name: "x" }), []).error).toBe("invalid");
    expect(targetBodyFromForm(form({ kind: "webhook", name: "x", url: "u", quietFrom: "22:00" }), []).error).toBe("quietInvalid");
  });
  it("Hilfen", () => {
    expect(secretRef(" a ")).toBe("secret:a");
    expect(secretRef("secret:a")).toBe("secret:a");
    expect(secretRef("")).toBe("");
    expect(secretNameOf("secret:a")).toBe("a");
    expect(suggestTargetId("Chat Ärger!", ["chat-arger"])).toBe("chat-arger-2");
    expect(testCodeKey("http_403")).toBe("notifications.test.http");
    expect(testCodeKey("timeout")).toBe("notifications.test.timeout");
  });
  it("jedes Ereignis und jeder Testcode hat einen Text in beiden Sprachen", () => {
    for (const locale of ["de", "en"] as const) {
      const catalog = getCatalog(locale) as Record<string, string>;
      for (const e of NOTIFICATION_EVENTS) expect(catalog[`notifications.event.${e}`], `${locale} ${e}`).toBeTruthy();
      for (const code of ["ok", "blocked", "invalid", "redirect", "timeout", "network", "unconfigured", "secrets", "http_500", "smtp_554", "smtp_error"]) expect(catalog[testCodeKey(code)], `${locale} ${code}`).toBeTruthy();
    }
  });
});

describe("NotificationsBoard", () => {
  let host: HTMLElement;
  let root: Root;
  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });
  const target: NotificationTargetView = { id: "chat", name: "Chat", kind: "webhook", url: "secret:slack-url", events: ["run-failed"], enabled: true, internal: false };
  const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  function render(user: Record<string, unknown>, props: Partial<React.ComponentProps<typeof NotificationsBoard>> = {}) {
    act(() =>
      root.render(
        <I18nProvider locale="de" catalog={getCatalog("de")}>
          <CurrentUserProvider user={user as never}>
            <NotificationsBoard projectId="p1" targets={[target]} secretNames={["slack-url"]} emailConfigured={false} limit={10} {...props} />
          </CurrentUserProvider>
        </I18nProvider>,
      ),
    );
  }

  it("Maintainer: Liste, Formular mit Testknopf, Geheimnis nur als Name, E-Mail-Hinweis", () => {
    render({ projects: { p1: { role: "maintainer", actions: { configureNotifications: true } } }, actions: {} });
    expect(q("notification-chat")?.textContent).toContain("Chat");
    expect(q("notification-test")).not.toBeNull();
    expect(q("notification-delete")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('[data-testid="notification-chat"] input[name="url"]')?.value).toBe("slack-url");
    expect(host.querySelector('[name="internal"]')).toBeNull();
    expect(q("notifications-email-off")).not.toBeNull();
    expect(q("notification-new")).not.toBeNull();
  });

  it("ohne Recht: nur Hinweis und Liste, kein Formular", () => {
    render({ projects: { p1: { role: "viewer", actions: {} } }, actions: {} });
    expect(q("no-permission")).not.toBeNull();
    expect(q("notification-test")).toBeNull();
    expect(q("notification-new")).toBeNull();
    expect(host.querySelector("form")).toBeNull();
  });

  it("Admin sieht die Markierung „intern“ und die Vorlagenauswahl", () => {
    render({ projects: { p1: { role: "admin", actions: { configureNotifications: true } } }, actions: { manageNotificationTemplates: true } }, { templates: [{ ...target, id: "vorlage", name: "Vorlage" }], emailConfigured: true });
    expect(host.querySelector('[name="internal"]')).not.toBeNull();
    expect(q("notification-adopt")?.textContent).toContain("Vorlage");
    expect(q("notifications-email-off")).toBeNull();
  });
});
