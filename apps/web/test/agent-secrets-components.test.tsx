// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { AgentSecretView, AgentSecretsView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const setAction = vi.fn<(prev: unknown, form: FormData) => Promise<unknown>>();
const testAction = vi.fn<(prev: unknown, form: FormData) => Promise<unknown>>();
vi.mock("@/app/actions", () => ({
  setAgentSecretAction: (prev: unknown, form: FormData) => setAction(prev, form),
  deleteAgentSecretAction: async () => ({ ok: true }),
  testAgentSecretAction: (prev: unknown, form: FormData) => testAction(prev, form),
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => <a href={href} {...rest}>{children as never}</a> }));

const { AgentSecretsBoard } = await import("@/components/agent-secrets-board");

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  setAction.mockReset();
  testAction.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: React.ReactNode) =>
  act(() =>
    root.render(
      <I18nProvider locale="de" catalog={getCatalog("de")}>
        {node}
      </I18nProvider>,
    ),
  );
const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
  });
};

const secret = (over: Partial<AgentSecretView> & { name: string }): AgentSecretView => ({ plugins: ["claude-code"], rotating: false, source: "none", env: "unset", global: null, overrides: [], ...over });
const view = (secrets: AgentSecretView[], over: Partial<AgentSecretsView> = {}): AgentSecretsView => ({ available: true, enabled: true, secrets, ...over });
const SECRETS = [
  secret({ name: "CLAUDE_CODE_OAUTH_TOKEN", source: "global", global: { updatedBy: "ada", updatedAt: "2026-12-12T10:15:00.000Z" } }),
  secret({ name: "CODEX_AUTH_JSON", plugins: ["codex"], rotating: true, source: "env", env: "set" }),
  secret({ name: "OTHER", source: "none", env: "unknown" }),
  secret({ name: "PROJ", source: "project", overrides: [{ projectId: "p1", updatedBy: "bob", updatedAt: "2026-12-13T08:00:00.000Z" }] }),
];

describe("AgentSecretsBoard", () => {
  it("zeigt Quelle (Projekt, Global, .env, unbekannt) und zuletzt geändert", () => {
    render(<AgentSecretsBoard view={view(SECRETS)} projectId="p1" />);
    expect(q("agent-secret-source-CLAUDE_CODE_OAUTH_TOKEN")?.textContent).toBe("Global");
    expect(q("agent-secret-source-CODEX_AUTH_JSON")?.textContent).toBe(".env");
    expect(q("agent-secret-source-OTHER")?.textContent).toBe("unbekannt");
    expect(q("agent-secret-source-PROJ")?.textContent).toBe("Projekt");
    expect(q("agent-secret-changed-PROJ")?.textContent).toContain("bob");
    expect(q("agent-secret-changed-PROJ")?.textContent).toContain("2026-12-13 08:00");
    expect(q("agent-secret-plugins-CODEX_AUTH_JSON")?.textContent).toBe("codex");
  });

  it("global: nicht gesetzt, wenn die .env als nicht gesetzt gemeldet ist; Änderung von ada", () => {
    render(<AgentSecretsBoard view={view([secret({ name: "A" }), SECRETS[0]!])} />);
    expect(q("agent-secret-source-A")?.textContent).toBe("nicht gesetzt");
    expect(q("agent-secret-changed-CLAUDE_CODE_OAUTH_TOKEN")?.textContent).toContain("ada");
    // Löschen nur, wo ein Wert im Tresor liegt
    expect(q("agent-secret-delete-A")).toBeNull();
    expect(q("agent-secret-delete-CLAUDE_CODE_OAUTH_TOKEN")).not.toBeNull();
  });

  it("Wertfeld: Passwort ohne Vorbelegung und ohne Autovervollständigung; rotierender Name als Textfeld, ebenfalls leer", () => {
    render(<AgentSecretsBoard view={view(SECRETS)} />);
    const plain = q("agent-secret-value-CLAUDE_CODE_OAUTH_TOKEN") as HTMLInputElement;
    expect(plain.type).toBe("password");
    expect(plain.value).toBe("");
    expect(plain.getAttribute("autocomplete")).toBe("off");
    const rotating = q("agent-secret-value-CODEX_AUTH_JSON") as HTMLTextAreaElement;
    expect(rotating.tagName).toBe("TEXTAREA");
    expect(rotating.value).toBe("");
    expect(rotating.getAttribute("autocomplete")).toBe("off");
  });

  it("ohne QUINE_SECRETS_KEY nur der Hinweis: keine Felder, keine Knöpfe", () => {
    render(<AgentSecretsBoard view={view(SECRETS, { available: false })} />);
    expect(q("agent-secrets-unavailable")?.textContent).toContain("QUINE_SECRETS_KEY");
    expect(host.querySelectorAll("input[name=value], textarea, button").length).toBe(0);
    expect(q("agent-secret-source-CLAUDE_CODE_OAUTH_TOKEN")).not.toBeNull();
  });

  it("Hinweis bei enabled=false mit Link zu den Einstellungen; bei enabled kein Hinweis", () => {
    render(<AgentSecretsBoard view={view(SECRETS, { enabled: false })} />);
    expect(q("agent-secrets-disabled")?.textContent).toContain("agentSecrets.enabled");
    expect(q("agent-secrets-disabled")?.querySelector("a")?.getAttribute("href")).toBe("/settings");
    render(<AgentSecretsBoard view={view(SECRETS)} />);
    expect(q("agent-secrets-disabled")).toBeNull();
  });

  it("nach Erfolg ist das Feld wieder leer", async () => {
    setAction.mockResolvedValue({ ok: true, message: "gespeichert" });
    render(<AgentSecretsBoard view={view([SECRETS[0]!])} />);
    const input = q("agent-secret-value-CLAUDE_CODE_OAUTH_TOKEN") as HTMLInputElement;
    const typed = ["tok", "x".repeat(10)].join("-");
    act(() => {
      input.value = typed;
    });
    await act(async () => {
      q("agent-secret-set-CLAUDE_CODE_OAUTH_TOKEN")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(setAction).toHaveBeenCalled();
    expect((q("agent-secret-value-CLAUDE_CODE_OAUTH_TOKEN") as HTMLInputElement).value).toBe("");
    expect(host.innerHTML).not.toContain(typed);
  });

  it("Testergebnis: nur Erfolg oder Fehler plus „nur Format geprüft“", async () => {
    testAction.mockResolvedValue({ ok: true, name: "CLAUDE_CODE_OAUTH_TOKEN", test: { ok: true, mode: "format" } });
    render(<AgentSecretsBoard view={view([SECRETS[0]!])} />);
    await act(async () => {
      q("agent-secret-test-form-CLAUDE_CODE_OAUTH_TOKEN")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    const text = q("agent-secret-test-result-CLAUDE_CODE_OAUTH_TOKEN")?.textContent ?? "";
    expect(text).toContain("Prüfung bestanden");
    expect(text).toContain("Nur das Format wurde geprüft");
    testAction.mockResolvedValue({ ok: true, name: "CLAUDE_CODE_OAUTH_TOKEN", test: { ok: false, mode: "format" } });
    await act(async () => {
      q("agent-secret-test-form-CLAUDE_CODE_OAUTH_TOKEN")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(q("agent-secret-test-result-CLAUDE_CODE_OAUTH_TOKEN")?.textContent).toContain("Prüfung nicht bestanden");
  });

  it("Projektansicht: eigener Titel", () => {
    render(<AgentSecretsBoard view={view(SECRETS)} projectId="p1" />);
    expect(q("agent-secrets-board")?.textContent).toContain("Überschreibung");
  });
});
