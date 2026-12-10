// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { CurrentUserProvider } from "@/components/current-user";
import { SettingsForm, type SettingRow } from "@/components/settings-form";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/app/actions", () => ({ saveSettingsAction: async () => ({ ok: true }), saveProjectSettingsAction: async () => ({ ok: true }) }));

const row = (key: string, description: string): SettingRow =>
  ({ key, type: "int", label: key, description, perProject: false, global: true, value: "1", isSet: false, origin: "Standard", originKind: "default", unit: undefined }) as unknown as SettingRow;

it("lange Beschreibung: erste Zeile sichtbar, Rest im Tooltip; kurze bleibt unverändert", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(
      createElement(CurrentUserProvider, {
        user: { actions: { saveSettings: true } as never },
        children: createElement(I18nProvider, {
          locale: "de",
          catalog: getCatalog("de"),
          children: createElement(SettingsForm, {
            sections: [{ id: "s", title: "S", rows: [row("a.long", "Erste Zeile.\nRest der Erklärung."), row("b.short", "Nur kurz.")] }],
            target: { kind: "global" },
          }),
        }),
      }),
    );
  });
  expect(host.querySelector('[data-testid="description-a.long"]')!.textContent).toBe("Erste Zeile.");
  const tip = host.querySelector('[data-testid="setting-a.long"] [role=tooltip]')!;
  expect(tip.textContent).toBe("Rest der Erklärung.");
  expect(host.querySelector("#setting-a\\.long")!.getAttribute("aria-describedby")).toContain(tip.id);
  expect(host.querySelector('[data-testid="description-b.short"]')!.textContent).toBe("Nur kurz.");
  expect(host.querySelector('[data-testid="setting-b.short"] [role=tooltip]')).toBeNull();
  act(() => root.unmount());
});
