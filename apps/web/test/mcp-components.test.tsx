// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import { agentFormFixture, server } from "./helpers/mcp-fixtures";
import type { McpTestView, SecretMeta } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const testAction = vi.fn<(prev: unknown, form: FormData) => Promise<unknown>>();
vi.mock("@/app/actions", () => {
  const noop = async () => ({ ok: true });
  return {
    adoptMcpTemplateAction: noop,
    deleteMcpServerAction: noop,
    saveMcpServerAction: noop,
    saveMcpTemplateAction: noop,
    deleteMcpTemplateAction: noop,
    setSecretAction: noop,
    deleteSecretAction: noop,
    testMcpServerAction: (prev: unknown, form: FormData) => testAction(prev, form),
    arrangeAgentAction: noop,
    copyAgentAction: noop,
    deleteAgentAction: noop,
    resetAgentFieldAction: noop,
    saveAgentAction: noop,
    saveAgentDefaultsAction: noop,
  };
});
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => <a href={href} {...rest}>{children as never}</a> }));

const { CurrentUserProvider } = await import("@/components/current-user");
const { McpServers, McpTest } = await import("@/components/mcp-servers");
const { McpTemplates } = await import("@/components/mcp-templates");
const { SecretsBoard } = await import("@/components/secrets-board");
const { AgentForm } = await import("@/components/agent-form");
const { AgentsBoard } = await import("@/components/agents-board");

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  testAction.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

function render(node: React.ReactNode, actions: Record<string, boolean> = { configureMcp: true, configureAgents: true }) {
  act(() =>
    root.render(
      <I18nProvider locale="de" catalog={getCatalog("de")}>
        <CurrentUserProvider user={{ actions }}>{node}</CurrentUserProvider>
      </I18nProvider>,
    ),
  );
}
const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

const secrets: SecretMeta[] = [
  { scope: "global", name: "gh", updatedBy: "ada", updatedAt: "2026-12-12T10:15:00Z", usedBy: ["gh-server"] },
  { scope: "p1", name: "frei", updatedBy: "bob", updatedAt: "2026-12-11T09:00:00Z", usedBy: [] },
];

describe("McpServers", () => {
  const props = { projectId: "p1", servers: [server("gh-server", { internal: true, tools: "list", toolNames: ["x"] }), server("fs", { enabled: false })], templates: [server("tpl", { name: "Vorlage" })], secrets: [], assignments: { "gh-server": ["Planer"] } };

  it("zeigt den Abschnitt nur mit configureMcp", () => {
    render(<McpServers {...props} />, {});
    expect(q("mcp-servers")).toBeNull();
    render(<McpServers {...props} />, { configureAgents: true });
    expect(q("mcp-servers")).toBeNull();
    render(<McpServers {...props} />);
    expect(q("mcp-servers")).not.toBeNull();
  });

  it("Liste: Art, Werkzeugmodus, Hosts, an/aus, intern, Zuordnung", () => {
    render(<McpServers {...props} />);
    expect(q("mcp-row-gh-server")).not.toBeNull();
    expect(q("mcp-tools-gh-server")?.textContent).toBe("Werkzeuge nach Namen");
    expect(q("mcp-hosts-gh-server")?.textContent).toBe("api.github.com");
    expect(q("mcp-internal-gh-server")).not.toBeNull();
    expect(q("mcp-internal-fs")).toBeNull();
    expect(q("mcp-enabled-fs")?.textContent).toBe("aus");
    expect(q("mcp-agents-gh-server")?.textContent).toBe("Planer");
    expect(q("mcp-agents-fs")?.textContent).toBe("keinem Agenten zugeordnet");
  });

  it("Formular: Felder je nach Art umschaltbar, Hinweis bei intern", () => {
    render(<McpServers {...props} servers={[]} />);
    expect(q("mcp-empty")).not.toBeNull();
    act(() => q("mcp-add")!.click());
    expect(q("mcp-field-command")).not.toBeNull();
    expect(q("mcp-field-url")).toBeNull();
    const kind = host.querySelector<HTMLSelectElement>('select[name="kind"]')!;
    act(() => {
      kind.value = "http";
      kind.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(q("mcp-field-url")).not.toBeNull();
    expect(q("mcp-field-command")).toBeNull();
    expect(q("mcp-internal-warning")).toBeNull();
    act(() => q("mcp-internal")!.click());
    expect(q("mcp-internal-warning")).not.toBeNull();
    // Werkzeugnamen nur im Modus „nach Namen“
    expect(q("mcp-field-toolNames")).toBeNull();
    const tools = host.querySelector<HTMLSelectElement>('select[name="tools"]')!;
    act(() => {
      tools.value = "list";
      tools.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(q("mcp-field-toolNames")).not.toBeNull();
  });

  it("Vorlage übernehmen: Hinweis auf fehlende Geheimnisse mit Link", () => {
    const tpl = server("tpl", { name: "Vorlage", headers: { Authorization: "Bearer secret:fehlt" } });
    render(<McpServers {...props} templates={[tpl]} />);
    const select = host.querySelector<HTMLSelectElement>("#mcp-template")!;
    act(() => {
      select.value = "tpl";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(q("mcp-missing-secrets")?.textContent).toContain("fehlt");
    expect(q("mcp-missing-secrets")?.querySelector("a")?.getAttribute("href")).toBe("/admin/secrets");
  });

  it("ohne Vorlagen ein Hinweis; ohne Schlüssel ein Warnhinweis", () => {
    render(<McpServers {...props} templates={[]} secretsAvailable={false} />);
    expect(q("mcp-no-templates")).not.toBeNull();
    expect(q("mcp-secrets-unavailable")?.textContent).toContain("QUINE_SECRETS_KEY");
  });

  it("zehn Server: Anlegen gesperrt", () => {
    const ten = Array.from({ length: 10 }, (_, i) => server(`s${i}`));
    render(<McpServers {...props} servers={ten} />);
    expect((q("mcp-add") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("McpTest (Testaufruf)", () => {
  const srv = server("gh", { tools: "read" });
  const done: McpTestView = { status: "done", result: { ok: true, tools: [{ name: "write", readOnly: false }, { name: "read", readOnly: true }], warnings: ["Werkzeug ohne Beschreibung"] } };

  it("Anfrage, dann Ergebnis: Werkzeugtabelle mit lesend/schreibend und Freigabe, Warnungen", async () => {
    testAction.mockResolvedValue({ ok: true, test: done });
    render(<McpTest projectId="p1" server={srv} />);
    await act(async () => {
      q("mcp-test-run-gh")!.click();
    });
    await flush();
    expect(testAction.mock.calls[0]?.[1]).toBeInstanceOf(FormData);
    expect((testAction.mock.calls[0]?.[1] as FormData).get("step")).toBe("request");
    expect(q("mcp-test-state-gh")?.textContent).toBe("verbunden");
    expect(q("mcp-tool-read")?.textContent).toContain("lesend");
    expect(q("mcp-tool-read")?.textContent).toContain("ja");
    expect(q("mcp-tool-write")?.textContent).toContain("schreibend");
    expect(q("mcp-tool-write")?.textContent).toContain("nein");
    expect([...q("mcp-test-tools-gh")!.querySelectorAll("tbody tr")].map((r) => r.getAttribute("data-testid"))).toEqual(["mcp-tool-read", "mcp-tool-write"]);
    expect(q("mcp-test-warnings-gh")?.textContent).toContain("ohne Beschreibung");
  });

  it("Fehlschlag zeigt den Grund", async () => {
    testAction.mockResolvedValue({ ok: true, test: { status: "done", result: { ok: false, error: "Verbindung abgelehnt" } } });
    render(<McpTest projectId="p1" server={srv} />);
    await act(async () => {
      q("mcp-test-run-gh")!.click();
    });
    await flush();
    expect(q("mcp-test-state-gh")?.textContent).toBe("fehlgeschlagen");
    expect(q("mcp-test-failed-gh")?.textContent).toContain("Verbindung abgelehnt");
  });

  it("ohne Antwort eines Workers: ausstehend, nach der Zeitgrenze „keine Antwort“ (kein endloses Warten)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-12T10:00:00Z"));
    testAction.mockResolvedValue({ ok: true, test: { status: "pending" } });
    render(<McpTest projectId="p1" server={srv} />);
    await act(async () => {
      q("mcp-test-run-gh")!.click();
    });
    expect(q("mcp-test-state-gh")?.textContent).toContain("ausstehend");
    expect(q("mcp-test-refresh-gh")).not.toBeNull();
    for (let i = 0; i < 40; i++) {
      await act(async () => {
        vi.setSystemTime(new Date(Date.now() + 2000));
        await vi.advanceTimersByTimeAsync(2000);
      });
    }
    expect(q("mcp-test-state-gh")?.textContent).toBe("keine Antwort");
    expect(q("mcp-test-timeout-gh")?.textContent).toContain("60 Sekunden");
    const calls = testAction.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(testAction.mock.calls.length).toBe(calls);
    expect((q("mcp-test-run-gh") as HTMLButtonElement).disabled).toBe(false);
    expect(host.textContent).not.toContain("ghp_SUPER");
  });
});

describe("SecretsBoard", () => {
  const projects = [{ id: "p1", name: "Projekt Eins" }];

  it("zeigt Name, zuletzt geändert von/am und Verwendung; Wertfelder sind leer, Passwort, ohne Autovervollständigung", () => {
    render(<SecretsBoard secrets={secrets} available projects={projects} />);
    expect(q("secret-row-global-gh")).not.toBeNull();
    expect(q("secret-changed-global-gh")?.textContent).toContain("ada");
    expect(q("secret-changed-global-gh")?.textContent).toContain("2026-12-12 10:15");
    expect(q("secret-used-global-gh")?.textContent).toBe("gh-server");
    expect(q("secret-used-p1-frei")?.textContent).toBe("nicht verwendet");
    expect(q("secrets-scope-p1")?.textContent).toContain("Projekt Eins");
    const values = [...host.querySelectorAll<HTMLInputElement>('input[name="value"]')];
    expect(values.length).toBe(3);
    for (const v of values) {
      expect(v.type).toBe("password");
      expect(v.value).toBe("");
      expect(v.getAttribute("autocomplete")).toBe("off");
    }
    // Nirgends ein Anzeigeelement für Werte
    expect(host.textContent).not.toMatch(/\*{4}|•{3}/);
    expect(host.querySelectorAll('input[type="text"][name="value"]')).toHaveLength(0);
  });

  it("Löschen gesperrt, solange ein Server das Geheimnis verwendet", () => {
    render(<SecretsBoard secrets={secrets} available projects={projects} />);
    expect((q("secret-delete-global-gh") as HTMLButtonElement).disabled).toBe(true);
    expect((q("secret-delete-p1-frei") as HTMLButtonElement).disabled).toBe(false);
  });

  it("ohne QUINE_SECRETS_KEY: deutlicher Hinweis, Formulare deaktiviert", () => {
    render(<SecretsBoard secrets={secrets} available={false} projects={projects} />);
    expect(q("secrets-unavailable")?.textContent).toContain("QUINE_SECRETS_KEY");
    expect(host.querySelector<HTMLInputElement>('input[name="value"]')!.disabled).toBe(true);
    expect((q("secret-save") as HTMLButtonElement).disabled).toBe(true);
  });

  it("leere Liste", () => {
    render(<SecretsBoard secrets={[]} available projects={projects} />);
    expect(q("secrets-empty")).not.toBeNull();
  });
});

describe("Zuordnung im Agenten", () => {
  const { defaults, agent } = agentFormFixture();
  const props = { mode: "project" as const, projectId: "p1", role: "implementer" as const, defaults: defaults.implementer, pluginNames: ["claude-code"], otherActive: 0 };
  const servers = [server("gh", { name: "GitHub" }), server("fs", { name: "Dateien", enabled: false })];

  it("Checkboxen der Projekt-Server, deaktivierte mit Hinweis, Auswahl vorbelegt", () => {
    const a = agent("dev", "implementer", { mcpServers: ["fs"], overridden: ["mcpServers"] });
    render(<AgentForm {...props} agent={a} initial={a} capabilities={{}} mcpServers={servers} />);
    expect(q("field-mcpServers")).not.toBeNull();
    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[name="mcpServers"]')];
    expect(boxes.map((b) => [b.value, b.checked])).toEqual([["gh", false], ["fs", true]]);
    expect(q("mcp-assign-fs")?.textContent).toContain("aus");
    expect(host.querySelector<HTMLInputElement>('input[name="fields"]')!.value.split(",")).toContain("mcpServers");
  });

  it("ausgeblendet, wenn das Plugin mcpHttp=false meldet", () => {
    const a = agent("dev", "implementer");
    render(<AgentForm {...props} agent={a} initial={a} capabilities={{ "claude-code": { mcpHttp: false } }} mcpServers={servers} />);
    expect(q("field-mcpServers")).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[name="fields"]')!.value.split(",")).not.toContain("mcpServers");
  });

  it("ohne Serverliste (kein Admin) fehlt das Feld und wird nicht gespeichert; Standardformular zeigt es nie", () => {
    const a = agent("dev", "implementer");
    render(<AgentForm {...props} agent={a} initial={a} capabilities={{}} />);
    expect(q("field-mcpServers")).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[name="fields"]')!.value.split(",")).not.toContain("mcpServers");
    render(<AgentForm {...props} mode="defaults" initial={defaults.implementer} capabilities={{}} mcpServers={servers} />);
    expect(q("field-mcpServers")).toBeNull();
  });

  it("zugeordneter, aber gelöschter Server bleibt sichtbar", () => {
    const a = agent("dev", "implementer", { mcpServers: ["weg"], overridden: ["mcpServers"] });
    render(<AgentForm {...props} agent={a} initial={a} capabilities={{}} mcpServers={servers} />);
    expect(q("mcp-assign-weg")?.textContent).toContain("gibt es nicht mehr");
  });

  it("die Agentenzeile nennt die zugeordneten Server", () => {
    const a = agent("dev", "implementer", { mcpServers: ["gh", "fs"] });
    render(<AgentsBoard projectId="p1" view={{ projectId: "p1", inherited: false, agents: [a], skillSources: { paths: [], names: [] }, defaults, problems: [] }} />);
    expect(q("agent-mcp-dev")?.textContent).toContain("gh, fs");
  });
});

describe("McpServers im Lesemodus (Maintainer)", () => {
  const props = { projectId: "p1", servers: [server("gh-server", { tools: "list", toolNames: ["x"], headers: { Authorization: "Bearer secret:gh" } }), server("fs", { enabled: false })], assignments: { "gh-server": ["Planer"] } };

  it("zeigt Liste und Zuordnung ohne Schreib-, Lösch-, Test- und Anlegeknöpfe, auch ohne configureMcp", () => {
    render(<McpServers {...props} readOnly />, { configureAgents: true });
    expect(q("mcp-servers-readonly")).not.toBeNull();
    expect(q("mcp-readonly-note")?.textContent).toContain("nur durch Admins");
    expect(q("mcp-name-gh-server")?.textContent).toBe("Server gh-server");
    expect(q("mcp-hosts-gh-server")?.textContent).toBe("api.github.com");
    expect(q("mcp-tools-gh-server")?.textContent).toBe("Werkzeuge nach Namen");
    expect(q("mcp-agents-gh-server")?.textContent).toBe("Planer");
    for (const id of ["mcp-add", "mcp-edit-gh-server", "mcp-delete-gh-server", "mcp-test-run-gh-server", "mcp-adopt-form", "mcp-no-templates", "mcp-form"]) expect(q(id), id).toBeNull();
    expect(host.querySelectorAll("button").length).toBe(0);
  });

  it("zeigt keine Geheimnis-Metadaten (nur Verweise erscheinen gar nicht als Wert)", () => {
    render(<McpServers {...props} secrets={secrets} readOnly />, { configureAgents: true });
    expect(host.textContent).not.toContain("ada");
    expect(host.textContent).not.toContain("2026-12-12");
  });
});

describe("McpTemplates", () => {
  it("Liste, Anlegen-Formular ohne Projekt und ohne Testknopf, Bearbeiten, Löschen mit Bestätigung", () => {
    render(<McpTemplates templates={[server("tpl", { name: "Vorlage" })]} />);
    expect(q("mcp-template-tpl")?.textContent).toContain("Vorlage");
    act(() => q("mcp-template-add")!.click());
    expect(q("mcp-form")).not.toBeNull();
    expect(host.querySelector('input[name="projectId"]')).toBeNull();
    expect(host.querySelector('input[name="isNew"]')?.getAttribute("value")).toBe("yes");
    expect(q("mcp-test-run-tpl")).toBeNull();
    act(() => q("mcp-cancel")!.click());
    act(() => q("mcp-template-edit-tpl")!.click());
    expect(host.querySelector('input[name="isNew"]')?.getAttribute("value")).toBe("no");
    expect(host.querySelector<HTMLInputElement>('input[name="name"]')?.value).toBe("Vorlage");
    act(() => q("mcp-cancel")!.click());
    expect(q("mcp-template-delete-confirm-tpl")).toBeNull();
    act(() => q("mcp-template-delete-tpl")!.click());
    expect(q("mcp-template-delete-confirm-tpl")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[name="confirm"]')?.value).toBe("yes");
  });

  it("leer und Ladefehler", () => {
    render(<McpTemplates templates={[]} />);
    expect(q("mcp-templates-empty")).not.toBeNull();
    render(<McpTemplates templates={[]} loadFailed />);
    expect(q("mcp-templates-error")).not.toBeNull();
    expect(q("mcp-template-add")).toBeNull();
  });
});
