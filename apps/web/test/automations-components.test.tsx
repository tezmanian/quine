// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { AutomationRunView, AutomationView, AutomationsView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ok = async () => ({ ok: true });
const saveAction = vi.fn<(prev: unknown, form: FormData) => Promise<unknown>>();
vi.mock("@/app/actions", () => ({
  saveAutomationAction: (prev: unknown, form: FormData) => saveAction(prev, form),
  toggleAutomationAction: ok,
  deleteAutomationAction: ok,
  runAutomationAction: ok,
}));
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => <a href={href} {...rest}>{children as never}</a> }));

const { AutomationsBoard } = await import("@/components/automations-board");

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  saveAction.mockReset();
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

const automation = (over: Partial<AutomationView> = {}): AutomationView => ({
  id: "a1",
  projectId: "p1",
  name: "Audit",
  type: "audit",
  trigger: { kind: "schedule", every: "daily" },
  command: "pnpm audit --json",
  format: "npm-audit",
  timeoutMinutes: 10,
  enabled: false,
  createdAt: "2026-12-16T10:00:00.000Z",
  createdBy: "ada",
  ...over,
});
const run = (over: Partial<AutomationRunView> = {}): AutomationRunView => ({ id: "r1", automationId: "a1", trigger: "manual", status: "ok", exitCode: 0, durationMs: 12_000, output: "", outputTruncated: false, finishedAt: "2026-12-16T11:30:00.000Z", ...over });
const view = (automations: AutomationView[], enabled = true): AutomationsView => ({ enabled, automations });

describe("AutomationsBoard", () => {
  it("Liste: Name, Auslöser, Format, Zeitlimit, Schalter Standard aus", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{}} canConfigure />);
    const row = q("automation-a1")!;
    expect(row.textContent).toContain("Audit");
    expect(row.textContent).toContain("Zeitplan: täglich");
    expect(row.textContent).toContain("npm-audit");
    expect(row.dataset.enabled).toBe("false");
    expect(q("automation-state-a1")?.textContent).toBe("aus");
    expect(q("automation-toggle-a1")?.textContent).toBe("Einschalten");
  });

  it("ohne Recht: keine Bedienelemente, keine Formulare, nur Anzeige", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{}} canConfigure={false} />);
    expect(q("automation-a1")).not.toBeNull();
    expect(host.querySelectorAll("form, button[type=submit], input, textarea, select").length).toBe(0);
    expect(q("automation-toggle-a1")).toBeNull();
    expect(q("automation-run-now-a1")).toBeNull();
    expect(q("automation-delete-a1")).toBeNull();
    expect(q("automation-form-new")).toBeNull();
    expect(q("automations-readonly")).not.toBeNull();
  });

  it("mit Recht: Anlegen-Formular, Löschen mit Bestätigung, Jetzt ausführen", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation({ enabled: true })])} runs={{}} canConfigure />);
    expect(q("automation-form-new")).not.toBeNull();
    expect((q("automation-confirm-a1") as HTMLInputElement).type).toBe("checkbox");
    expect(q("automation-run-now-a1")).not.toBeNull();
    expect(q("automation-toggle-a1")?.textContent).toBe("Ausschalten");
    expect(q("automations-readonly")).toBeNull();
  });

  it("Projekteinstellung aus: Hinweis mit Link; an: kein Hinweis", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation({ enabled: true })], false)} runs={{}} canConfigure />);
    expect(q("automations-disabled")?.textContent).toContain("automations.enabled");
    expect(q("automations-disabled")?.querySelector("a")?.getAttribute("href")).toBe("/projects/p1?tab=settings");
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{}} canConfigure />);
    expect(q("automations-disabled")).toBeNull();
  });

  it("leere Liste zeigt einen Hinweis", () => {
    render(<AutomationsBoard projectId="p1" view={view([])} runs={{}} canConfigure={false} />);
    expect(q("automations-empty")).not.toBeNull();
  });

  it("not-run: auffälliger Hinweis mit Grund, nie „0 Befunde“, auch wenn Befunde angehängt wären", () => {
    const r = run({ status: "not-run", reason: "Zeitlimit überschritten", exitCode: null, findings: [] });
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{ a1: [r] }} canConfigure />);
    expect(q("automation-run-status-r1")?.textContent).toBe("Nicht ausgeführt");
    const hint = q("automation-run-notrun-r1")!;
    expect(hint.textContent).toContain("Nicht ausgeführt");
    expect(hint.textContent).toContain("Zeitlimit überschritten");
    expect(q("automation-findings-r1")).toBeNull();
    expect(host.textContent).not.toMatch(/\b0 (Befunde|findings)/);
    expect(host.textContent).toContain("kein Exit-Code");
  });

  it("error: Fehlergrund, keine Befund-Tabelle", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{ a1: [run({ status: "error", reason: "Exit-Code 2 ohne Ausgabe", exitCode: 2 })] }} canConfigure />);
    expect(q("automation-run-error-r1")?.textContent).toContain("Exit-Code 2 ohne Ausgabe");
    expect(q("automation-findings-r1")).toBeNull();
    expect(host.textContent).not.toMatch(/\b0 (Befunde|findings)/);
  });

  it("ok ohne findings-Feld: keine Befund-Tabelle und keine Zahl", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{ a1: [run()] }} canConfigure />);
    expect(q("automation-findings-r1")).toBeNull();
    expect(host.querySelectorAll("table").length).toBe(0);
    expect(q("automation-run-status-r1")?.textContent).toBe("Ausgeführt");
    expect(q("automation-runs-a1")?.textContent).toContain("12 s");
  });

  it("ok mit Befunden: Tabelle, schwerste zuerst", () => {
    const findings = [
      { package: "low-pkg", version: "1.0.0", severity: "low" as const, advisoryId: "GHSA-1" },
      { package: "bad-pkg", version: "2.0.0", severity: "critical" as const, advisoryId: "GHSA-2", fixedVersion: "2.0.1", path: "app > bad-pkg" },
    ];
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{ a1: [run({ findings })] }} canConfigure />);
    const rows = host.querySelectorAll('[data-testid="automation-finding-row"]');
    expect(rows.length).toBe(2);
    expect(rows[0]?.textContent).toContain("bad-pkg");
    expect(rows[0]?.textContent).toContain("kritisch");
    expect(rows[0]?.textContent).toContain("2.0.1");
    expect(q("automation-findings-r1")?.textContent).toContain("2 Befunde");
  });

  it("Ausgabe, Grund und Befehl werden als Text gerendert, nie als HTML", () => {
    const evil = '<img src=x onerror="alert(1)"><script>window.__x=1</script>';
    render(<AutomationsBoard projectId="p1" view={view([automation({ command: evil })])} runs={{ a1: [run({ output: evil }), run({ id: "r2", status: "not-run", reason: evil, exitCode: null })] }} canConfigure />);
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("script")).toBeNull();
    expect(q("automation-run-output-r1")?.textContent).toBe(evil);
    expect(q("automation-command-a1")?.textContent).toBe(evil);
    expect(q("automation-run-notrun-r2")?.textContent).toContain(evil);
  });

  it("gekürzte Ausgabe wird vermerkt", () => {
    render(<AutomationsBoard projectId="p1" view={view([automation()])} runs={{ a1: [run({ output: "x", outputTruncated: true })] }} canConfigure />);
    expect(host.textContent).toContain("Die Ausgabe wurde gekürzt.");
  });
});
