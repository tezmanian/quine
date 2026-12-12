// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createT } from "@/i18n/translate";
import { getCatalog, referenceCatalog } from "@/i18n/messages";
import type { ProjectUsageView } from "@/lib/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let usage: ProjectUsageView;
vi.mock("@/i18n/server", () => ({ getT: async () => ({ locale: "de", t: createT("de", getCatalog("de"), referenceCatalog) }) }));
vi.mock("@/lib/api", () => ({ getProjectUsage: async () => usage }));

const { ProjectUsage } = await import("@/components/project-usage");

const base: ProjectUsageView = {
  projectId: "p",
  total: { runs: 3, tokens: 30, costUsd: 1, incomplete: false } as ProjectUsageView["total"],
  byDay: [],
  byStage: [],
  byModel: [],
  topTasks: [],
};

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

async function render(u: ProjectUsageView): Promise<void> {
  usage = u;
  const el = await ProjectUsage({ projectId: "p" });
  act(() => root.render(el));
}

describe("ProjectUsage: Rolle/Agent und Abweichung", () => {
  it("zeigt „davon abweichend: 2“ nur bei Zeilen mit Abweichung", async () => {
    await render({
      ...base,
      byRole: [{ role: "implementer", runs: 3, tokens: 30, costUsd: 1, incomplete: false, overridden: 2 }],
      byAgent: [
        { agentId: "implementer", role: "implementer", runs: 1, tokens: 10, costUsd: 0.4, incomplete: false },
        { agentId: "impl2", role: "implementer", runs: 2, tokens: 20, incomplete: false, overridden: 2 },
      ],
    });
    expect(host.querySelector("[data-testid=usage-by-role]")).not.toBeNull();
    expect(host.querySelector("[data-testid=usage-overridden-role-implementer]")?.textContent).toBe("davon abweichend: 2");
    expect(host.querySelector("[data-testid=usage-overridden-agent-implementer-impl2]")?.textContent).toBe("davon abweichend: 2");
    expect(host.querySelector("[data-testid=usage-overridden-agent-implementer-implementer]")).toBeNull();
    expect(host.querySelector("[data-testid=usage-overridden-note]")).not.toBeNull();
  });

  it("ohne Abweichung kein Hinweis", async () => {
    await render({ ...base, byAgent: [{ agentId: "implementer", role: "implementer", runs: 3, tokens: 30, costUsd: 1, incomplete: false }] });
    expect(host.querySelector("[data-testid=usage-by-agent]")).not.toBeNull();
    expect(host.querySelector("[data-testid=usage-overridden-note]")).toBeNull();
    expect(host.textContent).not.toContain("abweichend");
  });

  it("ältere Server ohne byRole/byAgent: Abschnitte fehlen", async () => {
    await render(base);
    expect(host.querySelector("[data-testid=usage-by-role]")).toBeNull();
    expect(host.querySelector("[data-testid=usage-by-agent]")).toBeNull();
  });
});
