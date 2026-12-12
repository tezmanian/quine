// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider } from "@/components/current-user";
import { PREVIEW_DELAY_MS, SettingsForm, type FormSection, type SettingRow } from "@/components/settings-form";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const preview = vi.hoisted(() => vi.fn());
vi.mock("@/app/actions", () => ({
  saveSettingsAction: async () => ({ ok: true }),
  saveProjectSettingsAction: async () => ({ ok: true }),
  previewBranchAction: preview,
}));

const row = {
  key: "scm.branchTemplate",
  type: "string",
  label: "Vorlage",
  description: "",
  maxLength: 200,
  format: "liquid-template",
  value: "",
  isSet: false,
  origin: "Standard",
  originKind: "default",
  warning: undefined,
} as unknown as SettingRow;
const sections: FormSection[] = [{ id: "scm", title: "Branches", rows: [row] }];

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  preview.mockReset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function typeAndWait(value: string) {
  const input = host.querySelector<HTMLInputElement>("input[name='scm.branchTemplate']")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await vi.advanceTimersByTimeAsync(PREVIEW_DELAY_MS + 10);
  });
}

function render() {
  act(() =>
    root.render(
      <CurrentUserProvider user={{ actions: { saveSettings: true, manageProjects: true } as never, projects: { p1: { actions: { manageProjects: true } } } as never }}>
        <I18nProvider locale="de" catalog={getCatalog("de")} timeZone="UTC">
          <SettingsForm sections={sections} target={{ kind: "project", projectId: "p1" }} />
        </I18nProvider>
      </CurrentUserProvider>,
    ),
  );
}

describe("Feld scm.branchTemplate", () => {
  it("zeigt die Vorschau des Servers, entprellt", async () => {
    preview.mockResolvedValue({ ok: true, branch: "quine/248-foo" });
    render();
    await typeAndWait("{{ ticket.id }}-foo");
    expect(preview).toHaveBeenLastCalledWith("p1", "{{ ticket.id }}-foo");
    expect(host.querySelector("[data-testid='branch-preview-scm.branchTemplate']")?.textContent).toContain("quine/248-foo");
  });

  it("zeigt den Fehler bei ungültiger Vorlage", async () => {
    preview.mockResolvedValue({ ok: false, error: "undefined variable: nope" });
    render();
    await typeAndWait("{{ nope }}");
    const el = host.querySelector("[data-testid='branch-preview-scm.branchTemplate']");
    expect(el?.textContent).toContain("undefined variable: nope");
    expect(el?.getAttribute("role")).toBe("alert");
  });
});
