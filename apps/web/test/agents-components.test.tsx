// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n/provider";
import { getCatalog } from "@/i18n/messages";
import type { AgentFields, AgentRoleId, AgentView, AgentsView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/app/actions", () => {
  const noop = async () => ({ ok: true });
  return { arrangeAgentAction: noop, copyAgentAction: noop, deleteAgentAction: noop, resetAgentFieldAction: noop, saveAgentAction: noop, saveAgentDefaultsAction: noop };
});
vi.mock("next/link", () => ({ default: ({ href, children, ...rest }: { href: string; children: unknown }) => <a href={href} {...rest}>{children as never}</a> }));

const { CurrentUserProvider } = await import("@/components/current-user");
const { AgentsBoard } = await import("@/components/agents-board");
const { AgentForm } = await import("@/components/agent-form");
const { AgentDefaultsForm } = await import("@/components/agent-defaults-form");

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

const base: AgentFields = { name: "Standard", plugin: "claude-code", model: "", effort: "", focus: "", prompt: "", skills: "all", invokeSkills: false, subagents: "off", maxSubagents: 3, mcpServers: [], enabled: true };
const ROLES: AgentRoleId[] = ["planner", "plan-critic", "answerer", "implementer", "ci-fixer", "conflict-resolver", "reviewer", "learner"];
const defaults = Object.fromEntries(ROLES.map((r) => [r, { ...base, name: `Std ${r}` }])) as Record<AgentRoleId, AgentFields>;
const agent = (id: string, role: AgentRoleId, over: Partial<AgentView> = {}): AgentView => ({ ...defaults[role], id, role, hash: "h", overridden: [], ...over });
const view = (agents: AgentView[], over: Partial<AgentsView> = {}): AgentsView => ({ projectId: "p1", inherited: false, agents, skillSources: { paths: [], names: [] }, defaults, problems: [], ...over });

function render(node: React.ReactNode, actions: Record<string, boolean> = { configureAgents: true }, locale: "de" | "en" = "de") {
  act(() =>
    root.render(
      <I18nProvider locale={locale} catalog={getCatalog(locale)}>
        <CurrentUserProvider user={{ actions }}>{node}</CurrentUserProvider>
      </I18nProvider>,
    ),
  );
}
const q = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("AgentsBoard", () => {
  const agents = [agent("planner", "planner"), agent("implementer", "implementer"), agent("sec", "reviewer", { overridden: ["focus"], focus: "Sicherheit" }), agent("code", "reviewer", { enabled: false, overridden: ["enabled"] })];

  it("zeigt je Rolle eine Karte mit Gruppenart und Liste", () => {
    render(<AgentsBoard projectId="p1" view={view(agents)} />);
    expect(host.querySelectorAll('[data-testid^="role-card-"]')).toHaveLength(8);
    expect(q("role-kind-reviewer")?.textContent).toBe("parallel");
    expect(q("role-kind-implementer")?.textContent).toBe("Ausweichen");
    expect([...q("role-list-reviewer")!.children].map((li) => li.getAttribute("data-testid"))).toEqual(["agent-row-sec", "agent-row-code"]);
    expect(q("role-empty-learner")).not.toBeNull();
  });

  it("leeres Modell: Standard der CLI, mit „zuletzt“ aus den Läufen; gesetztes Modell unverändert", () => {
    render(<AgentsBoard projectId="p1" view={view([agent("planner", "planner", { lastModel: "claude-sonnet-5-5" }), agent("implementer", "implementer"), agent("sec", "reviewer", { model: "opus", lastModel: "x" })])} />);
    expect(q("agent-row-planner")?.textContent).toContain("Standard der CLI (zuletzt: claude-sonnet-5-5)");
    expect(q("agent-row-implementer")?.textContent).toContain("Standard der CLI");
    expect(q("agent-row-implementer")?.textContent).not.toContain("zuletzt");
    expect(q("agent-row-sec")?.textContent).toContain("opus");
    expect(q("agent-row-sec")?.textContent).not.toContain("Standard der CLI");
  });

  it("Formular: Platzhalter des Modellfelds nennt das zuletzt genutzte Modell", () => {
    const a = agent("planner", "planner", { lastModel: "claude-sonnet-5-5" });
    render(<AgentForm mode="project" projectId="p1" role="planner" agent={a} defaults={defaults.planner} initial={a} pluginNames={["claude-code"]} capabilities={{}} otherActive={0} />);
    expect(host.querySelector<HTMLInputElement>('input[name="model"]')?.placeholder).toBe("Standard der CLI (zuletzt: claude-sonnet-5-5)");
    render(<AgentForm mode="defaults" role="planner" defaults={defaults.planner} initial={defaults.planner} pluginNames={["claude-code"]} capabilities={{}} otherActive={0} />);
    expect(host.querySelector<HTMLInputElement>('input[name="model"]')?.placeholder).toBe("Standard der CLI");
  });

  it("Standards-Seite: Modellfeld je Rolle nennt lastModels", () => {
    render(<AgentDefaultsForm defaults={defaults} pluginNames={["claude-code"]} capabilities={{}} lastModels={{ planner: { model: "claude-sonnet-5-5", at: "2026-12-10T10:00:00Z" } }} />);
    const model = (role: string) => q(`defaults-card-${role}`)!.querySelector<HTMLInputElement>('input[name="model"]')?.placeholder;
    expect(model("planner")).toBe("Standard der CLI (zuletzt: claude-sonnet-5-5)");
    expect(model("reviewer")).toBe("Standard der CLI");
  });

  it("Auf/Ab und an/aus tragen die Version vom Anzeigen als verstecktes Feld", () => {
    render(<AgentsBoard projectId="p1" view={view(agents, { version: "v-anzeige" })} />);
    for (const id of ["agent-up-code", "agent-down-sec", "agent-toggle-sec"]) {
      expect(q(id)?.closest("form")?.querySelector<HTMLInputElement>('input[name="version"]')?.value).toBe("v-anzeige");
    }
    expect(q("agent-delete-sec")?.closest("form")?.querySelector('input[name="version"]')).toBeNull();
  });

  it("kennzeichnet angepasst, Standard und aus", () => {
    render(<AgentsBoard projectId="p1" view={view(agents)} />);
    expect(q("agent-badge-sec")?.textContent).toBe("angepasst");
    expect(q("agent-badge-planner")?.textContent).toBe("Standard");
    expect(q("agent-off-code")).not.toBeNull();
    expect(q("agent-off-sec")).toBeNull();
  });

  it("Auf/Ab sind am Rand der Rolle gesperrt, + Agent führt zum Formular", () => {
    render(<AgentsBoard projectId="p1" view={view(agents)} />);
    expect((q("agent-up-sec") as HTMLButtonElement).disabled).toBe(true);
    expect((q("agent-down-sec") as HTMLButtonElement).disabled).toBe(false);
    expect((q("agent-down-code") as HTMLButtonElement).disabled).toBe(true);
    expect(q("agent-add-reviewer")?.getAttribute("href")).toBe("/projects/p1?tab=agents&agent=new&role=reviewer");
    expect(q("agent-edit-sec")?.getAttribute("href")).toBe("/projects/p1?tab=agents&agent=sec");
  });

  it("Hinweis bei geerbten Standards, Probleme und fehlende Skills", () => {
    render(<AgentsBoard projectId="p1" view={view([agent("planner", "planner", { skills: "a", skillsCheck: { available: [], missing: ["a"], known: true } })], { inherited: true, problems: ["Es fehlt ein Developer"] })} />);
    expect(q("agents-inherited")).not.toBeNull();
    expect(q("agents-problems")?.textContent).toContain("Es fehlt ein Developer");
    expect(q("agent-missing-planner")?.textContent).toContain("a");
  });

  it("ohne Recht nur Anzeige", () => {
    render(<AgentsBoard projectId="p1" view={view(agents)} />, {});
    expect(q("agent-edit-sec")).toBeNull();
    expect(q("agent-add-reviewer")).toBeNull();
    expect(q("agent-badge-sec")).not.toBeNull();
  });

  it("Kopieren nur, wenn es Vorlagen gibt", () => {
    render(<AgentsBoard projectId="p1" view={view(agents)} />);
    expect(q("agent-copy-form")).toBeNull();
    render(<AgentsBoard projectId="p1" view={view(agents)} copyOptions={[{ projectId: "p2", projectName: "Zwei", agentId: "x", agentName: "X", role: "reviewer" }]} />);
    expect(q("agent-copy-form")?.textContent).toContain("Zwei: X (Reviewer)");
  });
});

describe("AgentForm", () => {
  const props = { mode: "project" as const, projectId: "p1", role: "reviewer" as const, defaults: defaults.reviewer, capabilities: {}, pluginNames: ["claude-code"], otherActive: 0 };

  it("trägt die Version als verstecktes Feld, ohne Version fehlt es", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} version="v1" />);
    expect(host.querySelector<HTMLInputElement>('input[name="version"]')?.value).toBe("v1");
    render(<AgentForm {...props} agent={a} initial={a} />);
    expect(host.querySelector('input[name="version"]')).toBeNull();
  });

  it("markiert angepasste Felder mit Standardwert und „zurück auf Standard“, andere erben", () => {
    const a = agent("sec", "reviewer", { overridden: ["model"], model: "claude-opus" });
    render(<AgentForm {...props} agent={a} initial={a} />);
    expect(q("custom-model")).not.toBeNull();
    expect(q("default-model")?.textContent).toBe("Standard: leer");
    expect(q("reset-model")?.getAttribute("form")).toBe("agent-reset-form");
    expect(q("inherits-effort")).not.toBeNull();
    expect(q("custom-effort")).toBeNull();
    expect(q("reset-all")).not.toBeNull();
  });

  it("neuer Agent: keine Vererbungsanzeige, Kennungsfeld", () => {
    render(<AgentForm {...props} initial={defaults.reviewer} />);
    expect(q("field-id")).not.toBeNull();
    expect(host.querySelector('[data-testid^="inherits-"]')).toBeNull();
    expect(host.querySelector('[data-testid^="custom-"]')).toBeNull();
  });

  it("blendet vom Plugin nicht unterstützte Felder aus", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} capabilities={{ "claude-code": { subagents: false, skills: false, efforts: [] } }} />);
    for (const f of ["subagents", "maxSubagents", "skills", "invokeSkills", "effort"]) expect(q(`field-${f}`)).toBeNull();
    for (const f of ["name", "model", "focus", "prompt", "enabled"]) expect(q(`field-${f}`)).not.toBeNull();
    expect((host.querySelector('input[name="fields"]') as HTMLInputElement).value).not.toContain("subagents");
  });

  const can = { "claude-code": { subagents: true } };

  it("zeigt Subagents und Skills, wenn das Plugin sie kann", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} capabilities={can} />);
    for (const f of ["subagents", "maxSubagents", "skills", "invokeSkills", "effort"]) expect(q(`field-${f}`)).not.toBeNull();
    expect((host.querySelector('input[name="maxSubagents"]') as HTMLInputElement).max).toBe("4");
    expect(q("subagents-role-blocked")).toBeNull();
  });

  it("Subagents ohne Angabe des Plugins: unsichtbar (fail closed)", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} />);
    expect(q("field-subagents")).toBeNull();
    expect(q("subagents-role-blocked")).toBeNull();
  });

  it.each(["planner", "plan-critic", "reviewer"] as const)("%s zeigt die Subagents-Felder", (role) => {
    const a = agent("x", role);
    render(<AgentForm {...props} role={role} defaults={defaults[role]} agent={a} initial={a} capabilities={can} />);
    for (const f of ["subagents", "maxSubagents"]) expect(q(`field-${f}`)).not.toBeNull();
  });

  it("Rolle ohne Subagents: keine Felder, Hinweis, nicht in fields", () => {
    const a = agent("x", "implementer");
    render(<AgentForm {...props} role="implementer" defaults={defaults.implementer} agent={a} initial={a} capabilities={can} />);
    for (const f of ["subagents", "maxSubagents"]) expect(q(`field-${f}`)).toBeNull();
    expect(q("subagents-role-blocked")).not.toBeNull();
    expect((host.querySelector('input[name="fields"]') as HTMLInputElement).value).not.toContain("subagents");
  });

  it("Rolle ohne Subagents und Plugin ohne Fähigkeit: kein Hinweis", () => {
    const a = agent("x", "implementer");
    render(<AgentForm {...props} role="implementer" defaults={defaults.implementer} agent={a} initial={a} capabilities={{ "claude-code": { subagents: false } }} />);
    expect(q("subagents-role-blocked")).toBeNull();
  });

  it("Rollenteil ist nur lesend: keine Eingabefelder, mit Ausgabedatei", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} />);
    const part = q("role-part")!;
    expect(part.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect(q("role-part-output")?.textContent).toBe("review.json");
  });

  it("Kosten nur, wenn Daten da sind", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} />);
    expect(q("agent-usage")).toBeNull();
    const b = agent("sec", "reviewer", { usage: { costUsd: 1.5, tokens: 1000 } });
    render(<AgentForm {...props} agent={b} initial={b} />);
    expect(q("agent-usage")?.textContent).toContain("1.50 USD");
  });

  it("ohne Kostenangabe nur Läufe und Tokens, unvollständig gekennzeichnet", () => {
    const a = agent("sec", "reviewer", { usage: { runs: 3, tokens: 1000, incomplete: true } });
    render(<AgentForm {...props} agent={a} initial={a} />);
    const text = q("agent-usage")?.textContent ?? "";
    expect(text).toContain("1000");
    expect(text).not.toContain("USD");
    expect(q("agent-usage-incomplete")).not.toBeNull();
  });

  it("Schwerpunkt ist bei mehreren aktiven parallelen Agenten Pflicht", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} agent={a} initial={a} otherActive={1} />);
    expect((host.querySelector('input[name="focus"]') as HTMLInputElement).required).toBe(true);
    render(<AgentForm {...props} agent={a} initial={a} otherActive={0} />);
    expect((host.querySelector('input[name="focus"]') as HTMLInputElement).required).toBe(false);
  });

  it("Skills zeigen Quelle und Verfügbarkeit; fehlende rot, ungeprüfte als solche", () => {
    const a = agent("sec", "reviewer", { skills: "a, b", skillsCheck: { available: ["a"], missing: ["b"], known: true } });
    render(<AgentForm {...props} agent={a} initial={a} repoSkillNames={["a"]} />);
    expect(q("skill-a")?.textContent).toBe("a · Repo · verfügbar");
    expect(q("skill-b")?.textContent).toBe("b · Quelle offen · fehlt");
    expect(q("skills-unchecked")).toBeNull();
    const c = agent("sec", "reviewer", { skills: "a", skillsCheck: { available: [], missing: [], known: false } });
    render(<AgentForm {...props} agent={c} initial={c} />);
    expect(q("skill-a")?.textContent).toContain("noch nicht geprüft");
    expect(q("skills-unchecked")).not.toBeNull();
  });

  it("Standards-Formular: keine Vererbung, Hinweis auf erbende Projekte", () => {
    render(<AgentForm mode="defaults" role="planner" defaults={defaults.planner} initial={defaults.planner} pluginNames={["claude-code"]} capabilities={{}} otherActive={0} inheriting={2} />);
    expect(host.querySelector('[data-testid^="inherits-"]')).toBeNull();
    expect(q("inheriting-planner")?.textContent).toBe("2 Projekte erben ohne eigene Liste alles von den Standards.");
    expect(host.querySelector('input[name="agentId"]')).toBeNull();
  });

  it("englische Texte", () => {
    const a = agent("sec", "reviewer", { overridden: ["model"], model: "m" });
    render(<AgentForm {...props} agent={a} initial={a} />, { configureAgents: true }, "en");
    expect(q("custom-model")?.textContent).toBe("customized");
  });
});

describe("Rahmen und Verlauf im Formular", () => {
  const props = { mode: "project" as const, projectId: "p1", defaults: base, pluginNames: ["claude-code"], capabilities: {}, otherActive: 0 };
  const entry = { action: "set" as const, field: "prompt", old: "alt…", new: "neu…", by: "Ada", byId: "u1", at: "2026-12-11T14:03:00.000Z" };

  it("der feste Rahmen steht je Rolle nur lesend im Rollenteil", () => {
    for (const role of ROLES) {
      const a = agent("x", role);
      render(<AgentForm {...props} role={role} agent={a} initial={a} />);
      const frame = q("role-part-frame")!;
      expect(frame.textContent).toBeTruthy();
      expect(frame.textContent).not.toContain("agents.rolePart.frame");
      expect(frame.querySelectorAll("input, textarea, select")).toHaveLength(0);
    }
  });

  it("AgentHistory zeigt Einträge aufklappbar, den Leerzustand und den Fehlerhinweis", () => {
    const a = agent("sec", "reviewer");
    render(<AgentForm {...props} role="reviewer" agent={a} initial={a} history={[entry]} />);
    expect(q("agent-history")?.tagName).toBe("DETAILS");
    expect(q("agent-history-list")?.textContent).toContain("Ada");
    expect(q("agent-history-list")?.textContent).toContain("„alt…“ → „neu…“");
    render(<AgentForm {...props} role="reviewer" agent={a} initial={a} history={[]} />);
    expect(q("agent-history-empty")).not.toBeNull();
    render(<AgentForm {...props} role="reviewer" agent={a} initial={a} history={null} />);
    expect(q("agent-history-error")).not.toBeNull();
  });

  it("kein Verlauf bei neuem Agenten und in den Standards", () => {
    render(<AgentForm {...props} role="reviewer" initial={base} />);
    expect(q("agent-history")).toBeNull();
    render(<AgentForm {...props} mode="defaults" role="reviewer" initial={base} />);
    expect(q("agent-history")).toBeNull();
  });
});
