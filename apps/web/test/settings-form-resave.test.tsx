// @vitest-environment jsdom
import { createElement, useState, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CurrentUserProvider } from "@/components/current-user";
import { SettingsForm, type FormSection, type SettingRow, type SettingsTarget } from "@/components/settings-form";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";

/**
 * Ursache des Fehlers „zweites Speichern geht nicht“: React 19 setzt ein Formular nach einer Aktion zurück; unkontrollierte Felder
 * fallen auf ihr `defaultValue` zurück. Bleibt der `key` des Formulars gleich, wendet React die neuen Server-Werte nicht an, und
 * Zähler und Dreifach-Schalter (eigener State) behalten ihren alten Stand. Rot-Nachweis: Ohne `key={settingsVersion(...)}` am <form>
 * scheitern die Zurücksetzen-Tests (Zähler „7“ statt „0“, Schalter „true“ statt „mixed“); jsdom wendet neue `defaultValue` der Felder
 * selbst an, deshalb sind die Speichern-Tests allein nicht der Beleg, sichern aber den Ablauf (Wert kommt an, Feld zeigt ihn).
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const calls = vi.hoisted(() => ({ global: [] as Record<string, string>[], project: [] as Record<string, string>[] }));
const serverHook = vi.hoisted(() => ({ onAction: undefined as undefined | ((form: Record<string, string>) => void) }));

vi.mock("@/app/actions", () => {
  const record = (list: Record<string, string>[]) => async (_prev: unknown, form: FormData) => {
    const values = Object.fromEntries([...form.entries()].map(([k, v]) => [k, String(v)]));
    list.push(values);
    serverHook.onAction?.(values);
    return { ok: true };
  };
  return { saveSettingsAction: record(calls.global), saveProjectSettingsAction: record(calls.project) };
});

const row = (over: Partial<SettingRow> & Pick<SettingRow, "key" | "type">): SettingRow =>
  ({ label: over.key, description: "", perProject: true, global: true, value: "", isSet: false, origin: "Standard", originKind: "default", warning: undefined, ...over }) as SettingRow;

const textRow = (value: string, isSet: boolean): SettingRow =>
  row({ key: "prompts.planner", type: "string", maxLength: 100, multiline: true, value, isSet, originKind: isSet ? "ui" : "default" });
const boolRow = (value: string, isSet: boolean): SettingRow => row({ key: "flag.on", type: "bool", value, isSet, originKind: isSet ? "ui" : "default" });

interface Server {
  text: string;
  flag: string;
  name: string;
}
const sectionsOf = (s: Server): FormSection[] => [
  {
    id: "general",
    title: "Allgemein",
    rows: [textRow(s.text, s.text !== ""), boolRow(s.flag, s.flag !== "")],
    extra: createElement("input", { name: "name", "data-testid": "name", defaultValue: s.name }),
  },
];

/** Hält die „Server-Werte“ und baut nach der Aktion neu auf, wie es `revalidatePath` mit neuen Props tut. */
function Harness({ target }: { target: SettingsTarget }) {
  const [server, setServer] = useState<Server>({ text: "", flag: "", name: "Start" });
  serverHook.onAction = (form) => {
    setServer((cur) => {
      if (form.reset) return { ...cur, ...(form.reset === "prompts.planner" ? { text: "" } : { flag: "" }) };
      return { text: form["prompts.planner"] ?? cur.text, flag: form["flag.on"] ?? cur.flag, name: form.name ?? cur.name };
    });
  };
  return createElement(SettingsForm, { sections: sectionsOf(server), target, ...(target.kind === "project" ? { version: server.name } : {}) });
}

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  calls.global.length = 0;
  calls.project.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const mount = async (el: ReactElement) => {
  await act(async () => {
    root.render(createElement(CurrentUserProvider, { user: { actions: { saveSettings: true, manageProjects: true } as never, projects: { p1: { role: "maintainer", rights: [], actions: { manageProjects: true } } } }, children: createElement(I18nProvider, { locale: "de", catalog: getCatalog("de"), timeZone: "UTC", children: el }) }));
  });
};

const field = (name: string) => host.querySelector<HTMLTextAreaElement | HTMLInputElement>(`[name="${name}"]`)!;
const setValue = async (el: HTMLTextAreaElement | HTMLInputElement, value: string) => {
  await act(async () => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const submit = async (button?: Element) => {
  await act(async () => {
    const form = host.querySelector("form")!;
    const submitter = button ?? [...form.querySelectorAll<HTMLButtonElement>("button[type=submit]")].find((b) => !b.name)!;
    (submitter as HTMLButtonElement).click();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};
const count = () => host.querySelector('[data-testid="count-prompts.planner"]')!.textContent;
const counted = (n: number) => `${n} von 100 Zeichen`;

describe("SettingsForm: speichern → ändern → speichern", () => {
  it("global: der zweite Wert kommt bei der Aktion an und wird angezeigt; Zähler und Schalter folgen", async () => {
    await mount(createElement(Harness, { target: { kind: "global" } }));
    await setValue(field("prompts.planner"), "A");
    await submit();
    expect(calls.global.at(-1)?.["prompts.planner"]).toBe("A");
    expect(field("prompts.planner").value).toBe("A");
    expect(count()).toBe(counted(1));

    await setValue(field("prompts.planner"), "BBB");
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await submit();
    expect(calls.global).toHaveLength(2);
    expect(calls.global[1]?.["prompts.planner"]).toBe("BBB");
    expect(calls.global[1]?.["flag.on"]).toBe("true");
    expect(field("prompts.planner").value).toBe("BBB");
    expect(count()).toBe(counted(3));
    expect(host.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("true");
  });

  it("Projekt: Projektfeld (extra) und Einstellung beim zweiten Speichern", async () => {
    await mount(createElement(Harness, { target: { kind: "project", projectId: "p1" } }));
    await setValue(field("name"), "Eins");
    await setValue(field("prompts.planner"), "A");
    await submit();
    expect(calls.project[0]).toMatchObject({ projectId: "p1", name: "Eins", "prompts.planner": "A" });
    expect(field("name").value).toBe("Eins");

    await setValue(field("name"), "Zwei");
    await setValue(field("prompts.planner"), "B");
    await submit();
    expect(calls.project).toHaveLength(2);
    expect(calls.project[1]).toMatchObject({ projectId: "p1", name: "Zwei", "prompts.planner": "B" });
    expect(field("name").value).toBe("Zwei");
    expect(field("prompts.planner").value).toBe("B");
  });

  it("Zurücksetzen: Aktion bekommt reset=<Schlüssel>, danach zeigt das Feld den neuen Stand ohne Knopf", async () => {
    await mount(createElement(Harness, { target: { kind: "global" } }));
    await setValue(field("prompts.planner"), "A");
    await submit();
    const reset = () => host.querySelector('button[name="reset"][value="prompts.planner"]');
    expect(reset()).not.toBeNull();

    await setValue(field("prompts.planner"), "unsaved");
    await submit(reset()!);
    expect(calls.global.at(-1)?.reset).toBe("prompts.planner");
    expect(field("prompts.planner").value).toBe("");
    expect(count()).toBe(counted(0));
    expect(reset()).toBeNull();
  });
});

describe("SettingsForm: Dreifach-Schalter nach Zurücksetzen", () => {
  it("zeigt „nicht gesetzt“ (mixed), nicht den alten Zustand", async () => {
    await mount(createElement(Harness, { target: { kind: "global" } }));
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    await submit();
    expect(host.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("true");
    await submit(host.querySelector('button[name="reset"][value="flag.on"]')!);
    expect(calls.global.at(-1)?.reset).toBe("flag.on");
    expect(host.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("mixed");
  });
});

/** Server-Werte von außen steuern: die Aktion ändert nichts, der Neuaufbau kommt „verspätet“ per Rerender (revalidatePath, Live-Refresh). */
const mountWith = (server: Server) => mount(createElement(SettingsForm, { sections: sectionsOf(server), target: { kind: "global" } }));

describe("SettingsForm: verspäteter Neuaufbau verliert keine Eingabe", () => {
  it("Eingabe nach dem Speichern bleibt trotz Rerender mit neuer Version; nächstes Speichern holt den Stand nach", async () => {
    await mountWith({ text: "", flag: "", name: "" });
    await setValue(field("prompts.planner"), "3");
    await submit();
    expect(calls.global.at(-1)?.["prompts.planner"]).toBe("3");
    await setValue(field("prompts.planner"), "4");
    await mountWith({ text: "3", flag: "", name: "" });
    expect(field("prompts.planner").value).toBe("4");
    expect(count()).toBe(counted(1));
    await submit();
    expect(calls.global.at(-1)?.["prompts.planner"]).toBe("4");
    await mountWith({ text: "4", flag: "", name: "" });
    expect(field("prompts.planner").value).toBe("4");
  });

  it("Live-Refresh mit geänderten Server-Werten überschreibt eine ungespeicherte Eingabe nicht", async () => {
    await mountWith({ text: "alt", flag: "", name: "" });
    await setValue(field("prompts.planner"), "meine Eingabe");
    await mountWith({ text: "von anderem Nutzer", flag: "", name: "" });
    expect(field("prompts.planner").value).toBe("meine Eingabe");
  });

  it("ohne Eingabe wird neu aufgebaut", async () => {
    await mountWith({ text: "alt", flag: "", name: "" });
    await mountWith({ text: "neu", flag: "", name: "" });
    expect(field("prompts.planner").value).toBe("neu");
  });
});

describe("SettingsForm: Live-Refresh (SidebarRefresh/router.refresh) mit neuer version", () => {
  const mountProject = (version: string, text: string) => mount(createElement(SettingsForm, { sections: sectionsOf({ text, flag: "", name: version }), target: { kind: "project", projectId: "p1" }, version }));

  it("neue version und sections während einer Eingabe behalten die Eingabe", async () => {
    await mountProject("v1", "alt");
    await setValue(field("prompts.planner"), "getippt");
    await mountProject("v2", "neu vom Server");
    expect(field("prompts.planner").value).toBe("getippt");
  });

  it("nach erneutem Absenden wird die neueste Version übernommen", async () => {
    await mountProject("v1", "alt");
    await setValue(field("prompts.planner"), "getippt");
    await mountProject("v2", "zwischenstand");
    await submit();
    expect(calls.project.at(-1)?.["prompts.planner"]).toBe("getippt");
    await mountProject("v3", "getippt");
    expect(field("prompts.planner").value).toBe("getippt");
    expect(field("name").value).toBe("v3");
  });
});
